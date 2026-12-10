import { Suspense } from "react";
import { connection } from "next/server";
import { getSerializableSystemDetails } from "@/lib/system";
import { getMetricsHistory } from "@/lib/metrics-history";
import { runAllHealthChecks } from "@/lib/health";
import { getActionsSummary } from "@/lib/actions";
import { getDashboardLayout } from "@/lib/dashboard-layout";
import {
  getServerUserProfile,
  sanitizeProfileForClient,
} from "@/lib/auth";
import { APP_VERSION } from "@/lib/version";
import { getAppEnvironment } from "@/lib/runtime-paths";
import { RaspberryPiStats } from "./components/RaspberryPiStats";

function StatsSkeleton() {
  return (
    <div className="w-full max-w-6xl mx-auto px-4 py-8 space-y-6 animate-pulse">
      {/* Banner Skeleton */}
      <div className="h-24 rounded-2xl bg-zinc-200 dark:bg-zinc-900" />
      {/* KPI Cards Skeleton */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-6">
        <div className="h-44 rounded-2xl bg-zinc-200 dark:bg-zinc-900" />
        <div className="h-44 rounded-2xl bg-zinc-200 dark:bg-zinc-900" />
        <div className="h-44 rounded-2xl bg-zinc-200 dark:bg-zinc-900" />
        <div className="h-44 rounded-2xl bg-zinc-200 dark:bg-zinc-900" />
      </div>
      {/* Bottom Cards Skeleton */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        <div className="lg:col-span-2 h-64 rounded-2xl bg-zinc-200 dark:bg-zinc-900" />
        <div className="h-64 rounded-2xl bg-zinc-200 dark:bg-zinc-900" />
      </div>
    </div>
  );
}

async function SystemStatsLoader() {
  await connection();
  const profile = await getServerUserProfile();
  const initialProfile = sanitizeProfileForClient(profile);
  const appEnv = getAppEnvironment();

  if (!profile.authenticated) {
    return (
      <RaspberryPiStats
        initialData={null}
        initialHistoryData={null}
        initialHealthData={null}
        initialActionsData={null}
        initialProfile={initialProfile}
        initialLayout={null}
        appVersion={APP_VERSION}
        appEnv={appEnv}
      />
    );
  }

  const isAdmin = profile.role === "admin" && profile.canExecuteActions;

  const [
    initialData,
    initialHistoryData,
    initialHealthData,
    initialActionsData,
    initialLayout,
  ] = await Promise.all([
    getSerializableSystemDetails(),
    getMetricsHistory("24h"),
    runAllHealthChecks(),
    isAdmin ? getActionsSummary() : Promise.resolve(null),
    getDashboardLayout(profile.role),
  ]);

  return (
    <RaspberryPiStats
      initialData={initialData}
      initialHistoryData={initialHistoryData}
      initialHealthData={initialHealthData}
      initialActionsData={initialActionsData}
      initialProfile={initialProfile}
      initialLayout={initialLayout}
      appVersion={APP_VERSION}
      appEnv={appEnv}
    />
  );
}

export default function Home() {
  return (
    <main className="min-h-screen bg-slate-100/90 dark:bg-zinc-950 text-zinc-900 dark:text-zinc-100 flex flex-col justify-between transition-colors duration-200">
      <div className="pt-0 pb-4 md:py-4">
        <Suspense fallback={<StatsSkeleton />}>
          <SystemStatsLoader />
        </Suspense>
      </div>
      <footer className="w-full text-center pt-4 pb-24 md:py-4 text-xs text-zinc-600 dark:text-zinc-500 border-t border-zinc-300/80 dark:border-zinc-900 bg-white/80 dark:bg-zinc-950/60 backdrop-blur-xs space-y-1 transition-colors">
        <p>
          Raspberry Pi Real-time System Statistics &bull; v{APP_VERSION} &bull;
          Next.js Turbopack
        </p>
        <p>
          <a
            href="https://github.com/orhancavus"
            target="_blank"
            rel="noopener noreferrer"
            className="text-zinc-600 dark:text-zinc-400 hover:text-rose-500 dark:hover:text-rose-400 transition-colors inline-flex items-center gap-1.5"
          >
            <svg
              className="w-3.5 h-3.5"
              viewBox="0 0 24 24"
              fill="currentColor"
              aria-hidden="true"
            >
              <path
                fillRule="evenodd"
                clipRule="evenodd"
                d="M12 2C6.477 2 2 6.484 2 12.017c0 4.425 2.865 8.18 6.839 9.504.5.092.682-.217.682-.483 0-.237-.008-.868-.013-1.703-2.782.605-3.369-1.343-3.369-1.343-.454-1.158-1.11-1.466-1.11-1.466-.908-.62.069-.608.069-.608 1.003.07 1.53 1.032 1.53 1.032.892 1.53 2.341 1.088 2.91.832.092-.647.35-1.088.636-1.338-2.22-.253-4.555-1.113-4.555-4.951 0-1.093.39-1.988 1.029-2.688-.103-.253-.446-1.272.098-2.65 0 0 .84-.27 2.75 1.026A9.564 9.564 0 0112 6.844c.85.004 1.705.115 2.504.337 1.909-1.296 2.747-1.027 2.747-1.027.546 1.379.202 2.398.1 2.651.64.7 1.028 1.595 1.028 2.688 0 3.848-2.339 4.695-4.566 4.943.359.309.678.92.678 1.855 0 1.338-.012 2.419-.012 2.747 0 .268.18.58.688.482A10.019 10.019 0 0022 12.017C22 6.484 17.522 2 12 2z"
              />
            </svg>
            <span>https://github.com/orhancavus</span>
          </a>
        </p>
      </footer>
    </main>
  );
}
