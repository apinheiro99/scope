// Parallel fetch with a concurrency limit, per lane. Every Workday tenant sits behind one rate limiter: scanned in
// parallel they all end in HTTP 429, so they are fetched one at a time (the provider still paces its own pages).

const PROVIDER_CONCURRENCY: Record<string, number> = { workday: 1, 'career-site': 1 };

export interface FetchTask { providerId: string; run: () => Promise<void> }

async function parallelFetch(tasks: FetchTask[], limit: number): Promise<void> {
  let i = 0;
  const next = async () => {
    while (i < tasks.length) await tasks[i++].run();
  };
  await Promise.all(Array.from({ length: Math.min(limit, tasks.length) }, next));
}

export async function fetchInLanes(tasks: FetchTask[], limit: number): Promise<void> {
  const shared = Object.keys(PROVIDER_CONCURRENCY);
  await Promise.all([
    parallelFetch(tasks.filter((t) => !shared.includes(t.providerId)), limit),
    ...shared.map((id) => parallelFetch(tasks.filter((t) => t.providerId === id), PROVIDER_CONCURRENCY[id])),
  ]);
}
