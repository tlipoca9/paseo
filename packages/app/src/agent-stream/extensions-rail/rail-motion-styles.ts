export const RAIL_MOTION_STYLE_ELEMENT_ID = "paseo-extensions-rail-motion";

export const RAIL_MOTION_CSS = `
.paseo-rail-panel {
  transition: border-color 180ms ease, box-shadow 180ms ease;
}
.paseo-rail-pill {
  transition: transform 160ms cubic-bezier(0.22, 1, 0.36, 1), border-color 160ms ease, opacity 160ms ease;
}
.paseo-rail-pill:hover {
  transform: translateY(-1px);
  opacity: 1 !important;
}
.paseo-rail-dot {
  transition: background-color 240ms ease, box-shadow 240ms ease;
}
.paseo-rail-meter-fill {
  transition: width 600ms cubic-bezier(0.22, 1, 0.36, 1), background-color 320ms ease;
  position: relative;
  overflow: hidden;
}
.paseo-rail-accordion {
  display: grid;
  grid-template-rows: 0fr;
  opacity: 0;
  transition: grid-template-rows 210ms cubic-bezier(0.22, 1, 0.36, 1), opacity 180ms ease;
}
.paseo-rail-accordion[data-open="true"] {
  grid-template-rows: 1fr;
  opacity: 1;
}
.paseo-rail-accordion-inner {
  overflow: hidden;
  min-height: 0;
}
.paseo-rail-chevron {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  transition: transform 200ms cubic-bezier(0.22, 1, 0.36, 1);
}
.paseo-rail-chevron[data-open="true"] {
  transform: rotate(90deg);
}
.paseo-rail-row-hover {
  width: 100%;
  box-sizing: border-box;
  border-radius: 5px;
  transition: background-color 140ms ease;
}
.paseo-rail-row-hover:hover {
  background-color: rgba(128, 128, 128, 0.09);
}
.paseo-rail-tabular {
  font-variant-numeric: tabular-nums;
}
@media (prefers-reduced-motion: reduce) {
  .paseo-rail-panel,
  .paseo-rail-pill,
  .paseo-rail-dot,
  .paseo-rail-meter-fill,
  .paseo-rail-accordion,
  .paseo-rail-chevron,
  .paseo-rail-row-hover {
    transition: none !important;
  }
}
`;
