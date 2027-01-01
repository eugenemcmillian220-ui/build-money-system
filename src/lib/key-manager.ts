/**
 * key-manager.ts
 * Single-key manager for the approved AI provider:
 *   - ollama (Ollama Cloud, key from OLLAMA_API_KEY or OLLAMA_CLOUD_API_KEY)
 *
 * One key per provider. If a key hits errors it enters cooldown,
 * then automatically recovers after COOLDOWN_MS.
 */

export type ProviderName = "ollama";

interface KeyEntry {
  key: string;
  errorCount: number;
  cooldownUntil: number; // epoch ms
}

const COOLDOWN_MS = 60_000; // 60 seconds
const ERROR_THRESHOLD = 3;

const ALL_PROVIDERS: ProviderName[] = ["ollama"];

class KeyManager {
  private entries: Map<ProviderName, KeyEntry | null> = new Map();

  constructor() {
    this.entries.set(
      "ollama",
      this.readFirstKey(["OLLAMA_API_KEY", "OLLAMA_CLOUD_API_KEY", "OLLAMA_API_KEYS"]),
    );
  }

  private readKey(envVar: string): KeyEntry | null {
    const raw = process.env[envVar];
    if (!raw || !raw.trim()) return null;
    // Support comma-separated key pools — use the first key
    const key = raw.trim().split(",")[0].trim();
    if (!key) return null;
    return { key, errorCount: 0, cooldownUntil: 0 };
  }

  private readFirstKey(envVars: string[]): KeyEntry | null {
    for (const envVar of envVars) {
      const entry = this.readKey(envVar);
      if (entry) return entry;
    }
    return null;
  }

  isConfigured(provider: ProviderName): boolean {
    return this.entries.get(provider) !== null && this.entries.get(provider) !== undefined;
  }

  isAnyConfigured(): boolean {
    return ALL_PROVIDERS.some((p) => this.isConfigured(p));
  }

  getKey(provider: ProviderName): string | null {
    const entry = this.entries.get(provider);
    if (!entry) return null;

    const now = Date.now();

    // Key is on cooldown
    if (entry.cooldownUntil > now) {
      console.warn(
        `[key-manager] ${provider} key is on cooldown for ${Math.round((entry.cooldownUntil - now) / 1000)}s more`
      );
      // Still return the key as last resort — caller decides whether to use it
      return entry.key;
    }

    return entry.key;
  }

  reportError(provider: ProviderName, _key?: string): void {
    const entry = this.entries.get(provider);
    if (!entry) return;
    entry.errorCount++;
    if (entry.errorCount >= ERROR_THRESHOLD) {
      entry.cooldownUntil = Date.now() + COOLDOWN_MS;
      console.warn(
        `[key-manager] ${provider} entered ${COOLDOWN_MS / 1000}s cooldown after ${entry.errorCount} errors`
      );
    }
  }

  reportSuccess(provider: ProviderName, _key?: string): void {
    const entry = this.entries.get(provider);
    if (!entry) return;
    entry.errorCount = 0;
    entry.cooldownUntil = 0;
  }

  resetKey(provider: ProviderName): void {
    const envAliases: Record<ProviderName, string[]> = {
      ollama: ["OLLAMA_API_KEY", "OLLAMA_CLOUD_API_KEY", "OLLAMA_API_KEYS"],
    };
    this.entries.set(provider, this.readFirstKey(envAliases[provider]));
  }

  status(): Record<ProviderName, { configured: boolean; onCooldown: boolean; cooldownRemainingMs: number }> {
    const now = Date.now();
    return Object.fromEntries(
      ALL_PROVIDERS.map((p) => {
        const entry = this.entries.get(p);
        const cooldownRemaining = entry ? Math.max(0, entry.cooldownUntil - now) : 0;
        return [
          p,
          {
            configured: !!entry,
            onCooldown: cooldownRemaining > 0,
            cooldownRemainingMs: cooldownRemaining,
          },
        ];
      })
    ) as Record<ProviderName, { configured: boolean; onCooldown: boolean; cooldownRemainingMs: number }>;
  }
}

export const keyManager = new KeyManager();
