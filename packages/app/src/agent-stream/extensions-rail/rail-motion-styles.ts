export const RAIL_MOTION_CSS = `
.paseo-rail { position:absolute; top:16px; max-height:calc(100% - 32px); overflow:auto;
  z-index:2; box-sizing:border-box; border:1px solid; border-radius:10px; padding:6px;
  font-size:12px; line-height:18px; font-variant-numeric:tabular-nums; }
.paseo-rail-row-hover, .paseo-rail-item {display:flex; align-items:center; gap:6px; padding:3px 6px}
.paseo-rail-row-hover {width:100%; min-height:26px; font:inherit; color:inherit; cursor:pointer;
  justify-content:space-between; background:transparent; border:none; border-radius:6px; transition:background-color 140ms ease}
.paseo-rail-row-hover:hover {background:var(--rail-hover)}
.paseo-rail-item span {overflow:hidden; text-overflow:ellipsis; white-space:nowrap}
.paseo-rail-item[data-used=true] {color:var(--rail-active); font-weight:500}
.paseo-rail-item small {margin-left:auto}
.paseo-rail-row-hover > span:last-child { margin-left:auto }
.paseo-rail-group {padding:6px 6px 0; font-weight:500; text-transform:capitalize}
.paseo-rail-accordion summary::-webkit-details-marker {display:none}
.paseo-rail-accordion::details-content {transition:opacity 180ms ease;opacity:0}
.paseo-rail-accordion[open]::details-content {opacity:1}
.paseo-rail-chevron {display:flex; transition:transform 200ms ease}
.paseo-rail-accordion[open] .paseo-rail-chevron {transform:rotate(90deg)}
@media (prefers-reduced-motion: reduce) {
  .paseo-rail-chevron, .paseo-rail-row-hover {transition:none}
  .paseo-rail-accordion::details-content {transition:none}
}
`;
