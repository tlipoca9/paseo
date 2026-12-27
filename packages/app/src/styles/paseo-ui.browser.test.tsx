import React, { useState } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import {
  Button,
  Disclosure,
  Kbd,
  Popover,
  SearchField,
  SegmentedControl,
  StatusDot,
  Tabs,
} from "@/plugins/react-native/primitives";

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal("React", React);
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  flushSync(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

function Details() {
  const [open, setOpen] = useState(false);
  return (
    <Disclosure label="Details" open={open} onOpenChange={setOpen}>
      <StatusDot status="running" accessibilityLabel="Running" />
      <Kbd>Ctrl</Kbd>
    </Disclosure>
  );
}

it("expands details with a labeled dot and a fixed keycap line height", async () => {
  flushSync(() => root.render(<Details />));
  const details = page.getByRole("button", { name: "Details" });
  await expect.element(details).toHaveAttribute("aria-expanded", "false");
  await details.click();
  await expect.element(details).toHaveAttribute("aria-expanded", "true");
  const dot = page.getByRole("img", { name: "Running" });
  await expect.element(dot).toHaveStyle({ width: "6px", height: "6px" });
  expect(getComputedStyle(page.getByText("Ctrl").element()).lineHeight).not.toBe("normal");
  await details.click();
  await expect.element(dot).not.toBeInTheDocument();
});

const options = [
  { label: "First", value: "one" },
  { label: "Unavailable", value: "two", disabled: true },
  { label: "Last", value: "three" },
];

function ExampleTabs() {
  const [value, setValue] = useState("one");
  return <Tabs options={options} value={value} onValueChange={setValue} />;
}

it("moves the single selected tab past disabled options", async () => {
  flushSync(() => root.render(<ExampleTabs />));
  const first = page.getByRole("tab", { name: "First" });
  const last = page.getByRole("tab", { name: "Last" });
  await first.click();
  await userEvent.keyboard("{ArrowRight}");
  await expect.element(last).toHaveAttribute("aria-selected", "true");
  await expect.element(first).toHaveAttribute("aria-selected", "false");
  expect(first.element().getAttribute("tabindex")).toBe("-1");
  expect(last.element().getAttribute("tabindex")).toBe("0");
  await last.click();
  await first.click();
  await expect.element(first).toHaveAttribute("aria-selected", "true");
});

const buttonTrigger = <Button>Options</Button>;
const domTrigger = <button type="button">Options</button>;

function ExamplePopover({ dom }: { dom: boolean }) {
  const [open, setOpen] = useState(false);
  return (
    <Popover open={open} onOpenChange={setOpen} trigger={dom ? domTrigger : buttonTrigger}>
      <Kbd>Esc</Kbd>
    </Popover>
  );
}

it.each([false, true])(
  "opens a popover and restores focus on Escape (DOM trigger %s)",
  async (dom) => {
    flushSync(() => root.render(<ExamplePopover dom={dom} />));
    const button = page.getByRole("button", { name: "Options" });
    await button.click();
    await expect.element(page.getByText("Esc")).toBeVisible();
    await userEvent.keyboard("{Escape}");
    await expect.element(page.getByText("Esc")).not.toBeInTheDocument();
    await expect.element(button).toHaveFocus();
  },
);

it("keeps pointer input focus neutral and restores the ring on keyboard navigation", async () => {
  const { watchAppearance } = await import("@/appearance/apply-theme-vars.web");
  const stop = watchAppearance();
  host.style.setProperty("--paseo-ring", "red");
  host.style.setProperty("--paseo-border-strong", "gray");
  host.style.setProperty("--paseo-border", "silver");
  host.innerHTML =
    '<input class="paseo-input" aria-label="Search"><button class="paseo-btn">Next</button>';
  try {
    const input = page.getByRole("textbox", { name: "Search" });
    const width = input.element().getBoundingClientRect().width;
    await input.click();
    const style = getComputedStyle(input.element());
    expect(style.outlineWidth).toBe("0px");
    expect(style.borderTopWidth).toBe("1px");
    expect(style.borderTopColor).toBe("rgb(128, 128, 128)");
    expect(input.element().getBoundingClientRect().width).toBe(width);
    await userEvent.keyboard("{Tab}{Shift>}{Tab}{/Shift}");
    expect(style.outlineWidth).toBe("2px");
    expect(style.outlineColor).toBe("rgb(255, 0, 0)");
  } finally {
    stop?.();
  }
});

it("shows the keyboard ring on the plugin search field without changing its layout", async () => {
  const { watchAppearance } = await import("@/appearance/apply-theme-vars.web");
  const stop = watchAppearance();
  host.style.setProperty("--paseo-ring", "red");
  const onChangeText = vi.fn();
  flushSync(() =>
    root.render(
      <>
        <button type="button">Before</button>
        <SearchField value="" placeholder="Filter" testID="search" onChangeText={onChangeText} />
      </>,
    ),
  );
  try {
    const input = page.getByRole("textbox", { name: "Filter" });
    const field = host.querySelector('[data-testid="search-container"]')!;
    const width = field.getBoundingClientRect().width;
    await input.click();
    expect(getComputedStyle(field).outlineWidth).toBe("0px");
    await userEvent.keyboard("{Shift>}{Tab}{/Shift}{Tab}");
    expect(getComputedStyle(field).outlineWidth).toBe("2px");
    expect(field.getBoundingClientRect().width).toBe(width);
  } finally {
    stop?.();
  }
});

it.each(["primary", "destructive"])("retains %s label ink on hover", async (variant) => {
  for (const token of ["fg", "accent-fg", "danger-fg"]) {
    host.style.setProperty("--paseo-" + token, token === "fg" ? "black" : "white");
  }
  flushSync(() =>
    root.render(
      <button type="button" className="paseo-btn" data-variant={variant}>
        Action
      </button>,
    ),
  );
  const button = page.getByRole("button", { name: "Action" });
  await button.hover();
  expect(getComputedStyle(button.element()).color).toBe("rgb(255, 255, 255)");
});

it("lifts default .paseo-btn to surface-3 on hover while ghost uses surface-hover", async () => {
  host.style.setProperty("--paseo-surface-2", "rgb(45, 49, 66)");
  host.style.setProperty("--paseo-surface-3", "rgb(54, 59, 78)");
  host.style.setProperty("--paseo-surface-hover", "rgb(42, 45, 55)");
  host.style.setProperty("--paseo-border", "rgb(39, 43, 58)");
  host.style.setProperty("--paseo-border-strong", "rgb(54, 60, 80)");
  host.style.setProperty("--paseo-fg", "rgb(239, 241, 247)");
  flushSync(() =>
    root.render(
      <>
        <button type="button" className="paseo-btn">
          Solid
        </button>
        <button type="button" className="paseo-btn" data-variant="ghost">
          Ghost
        </button>
      </>,
    ),
  );
  const solid = page.getByRole("button", { name: "Solid" });
  await solid.hover();
  expect(getComputedStyle(solid.element()).backgroundColor).toBe("rgb(54, 59, 78)");
  expect(getComputedStyle(solid.element()).borderTopColor).toBe("rgb(54, 60, 80)");

  const ghost = page.getByRole("button", { name: "Ghost" });
  await ghost.hover();
  expect(getComputedStyle(ghost.element()).backgroundColor).toBe("rgb(42, 45, 55)");
});

const SEG_COLUMN_STYLE = { display: "flex", flexDirection: "column", width: 480 } as const;
const SEG_ROW_STYLE = {
  display: "flex",
  flexDirection: "row",
  alignItems: "center",
  height: 64,
} as const;
const NOOP = () => {};

it("fits SegmentedControl and .paseo-seg to content in flex columns without breaking row centering", () => {
  const choices = [
    { label: "Concise", value: "concise" },
    { label: "Balanced", value: "balanced" },
  ];
  flushSync(() =>
    root.render(
      <>
        <div style={SEG_COLUMN_STYLE}>
          <SegmentedControl
            options={choices}
            value="concise"
            onValueChange={NOOP}
            testID="seg-fit"
          />
          <SegmentedControl
            options={choices}
            value="concise"
            onValueChange={NOOP}
            fill
            testID="seg-fill"
          />
          <div className="paseo-seg" data-testid="css-seg">
            <button type="button">One</button>
            <button type="button">Two</button>
          </div>
        </div>
        <div data-testid="row-bar" style={SEG_ROW_STYLE}>
          <SegmentedControl
            options={choices}
            value="concise"
            onValueChange={NOOP}
            testID="seg-row"
          />
        </div>
      </>,
    ),
  );
  const fit = host.querySelector<HTMLElement>('[data-testid="seg-fit"]')!;
  const fill = host.querySelector<HTMLElement>('[data-testid="seg-fill"]')!;
  const cssSeg = host.querySelector<HTMLElement>('[data-testid="css-seg"]')!;
  const rowBar = host.querySelector<HTMLElement>('[data-testid="row-bar"]')!;
  const rowSeg = host.querySelector<HTMLElement>('[data-testid="seg-row"]')!;

  expect(fit.getBoundingClientRect().width).toBeLessThan(300);
  expect(cssSeg.getBoundingClientRect().width).toBeLessThan(300);
  expect(fill.getBoundingClientRect().width).toBeGreaterThan(450);

  const barRect = rowBar.getBoundingClientRect();
  const segRect = rowSeg.getBoundingClientRect();
  const barCenter = barRect.top + barRect.height / 2;
  const segCenter = segRect.top + segRect.height / 2;
  expect(Math.abs(barCenter - segCenter)).toBeLessThan(2);
});
