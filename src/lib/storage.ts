export const KEYS = {
  dashboardPassword: "ct_dashboard_password",
  webhookSecret: "ct_webhook_secret",
} as const;

function safeGet(key: string): string {
  if (typeof window === "undefined") return "";
  try {
    return window.localStorage.getItem(key) ?? "";
  } catch {
    return "";
  }
}

function safeSet(key: string, value: string): void {
  if (typeof window === "undefined") return;
  try {
    if (value) window.localStorage.setItem(key, value);
    else window.localStorage.removeItem(key);
  } catch {
    // ignore (private mode / blocked storage)
  }
}

export function loadConfig() {
  return {
    dashboardPassword: safeGet(KEYS.dashboardPassword),
    webhookSecret: safeGet(KEYS.webhookSecret),
  };
}

export function saveConfig(next: {
  dashboardPassword?: string;
  webhookSecret?: string;
}) {
  if (next.dashboardPassword !== undefined) {
    safeSet(KEYS.dashboardPassword, next.dashboardPassword);
  }
  if (next.webhookSecret !== undefined) {
    safeSet(KEYS.webhookSecret, next.webhookSecret);
  }
}

export function clearConfig() {
  safeSet(KEYS.dashboardPassword, "");
  safeSet(KEYS.webhookSecret, "");
}
