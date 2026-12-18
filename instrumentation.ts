export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const [{ ensureMetricsHistoryCollectorStarted }, { ensureAccessibilityCollectorStarted }] =
      await Promise.all([
        import("./lib/metrics-history"),
        import("./lib/accessibility"),
      ]);
    await Promise.all([
      ensureMetricsHistoryCollectorStarted(),
      ensureAccessibilityCollectorStarted(),
    ]);
  }
}
