// Older background task panels predate explicit drawer locations.
const backgroundTasks = { locations: ["workspace", "drawer"], order: 0 } as const;
const standard = { locations: ["workspace"], order: 1 } as const;

export function panelDefaults(pluginId: string, panelId: string) {
  return pluginId === "paseo-bg-shell" && panelId === "bg-tasks" ? backgroundTasks : standard;
}
