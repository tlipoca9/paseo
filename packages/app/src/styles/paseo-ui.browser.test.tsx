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
