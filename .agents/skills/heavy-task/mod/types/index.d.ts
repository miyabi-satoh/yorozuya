export type HeavyWaitWaiting = { command: string; since: number; kind: 'judge' | 'memory'; seen: string[] } | null

declare module 'claude-code' {
  interface PluginState {
    'heavy-wait': { waiting: HeavyWaitWaiting }
  }
}
