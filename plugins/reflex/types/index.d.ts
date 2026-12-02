// Reflex health-widget mod — $.state contract.
// Required by the mods runtime: $.state atom refs (`plugin: 'reflex'`,
// key: 'health') are validated against this declaration. The engine
// regenerates its own claude-code types alongside this file when the mod
// loads from a watched folder; keep the shape in sync with
// hooks/register-health.js INITIAL / poll().

declare module 'claude-code' {
  interface PluginState {
    reflex: {
      health: {
        ready: boolean
        stats: {
          status?: string
          asks?: number
          denyOverridden?: number
          perClass?: unknown[]
          candidates?: { class?: string; reasons?: string[] }[]
        } | null
        trips: string[]
        infos: string[]
        pendingDisable: string | null
        namesExpanded: boolean
        candidates: { class?: string; reasons?: string[] }[]
        atMs: number
        gateOn: boolean
        mode: string | null
      }
    }
  }
}
