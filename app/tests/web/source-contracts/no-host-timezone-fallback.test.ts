// Run: node --test tests/web/source-contracts/no-host-timezone-fallback.test.ts
// Taiga SCOPE Task #879: SCOPE has no timezone configuration. The server/container OS clock is the only authority, so (1) no runtime
// module reads or writes a timezone setting, (2) the removed loader/provider/config plumbing stays gone, and (3) the web formatters never
// fall back to the BROWSER zone: they use the zone the server provided (system-clock.ts serverTimeZone()).
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
const url = (rel: string) => new URL(`../../../${rel}`, import.meta.url);
const code = (rel: string) => readFileSync(url(rel), "utf8")
    .split("\n")
    .filter((l) => !/^\s*(\/\/|\/?\*)/.test(l))
    .join("\n");
const TIME_MODULES = [
    "src/system-time.ts",
    "src/logger.ts",
    "lib/scheduler-time.ts",
    "src/lib/operational/system-clock.ts",
    "src/lib/operational/format-time.ts",
    "src/observability-api/routes/system-settings.ts",
    "web/src/app/layout.tsx",
];
const NO_GLOBAL = /__SCOPE_SERVER_TZ|serverTimeZone|globalThis\.__|SERVER_TZ/;
test("no runtime module depends on a timezone setting, cache or loader", () => {
    const offenders = TIME_MODULES.filter((f) => /system_timezone|getSystemTimezone|ensureSystemTimezone|SystemTimezoneUnavailableError|setSystemTimezone|resetSystemTimezoneCache|primeSystemTimezone|SystemTimezoneProvider|system-timezone-(loader|server)/.test(code(f)));
    assert.deepEqual(offenders, []);
});
test("the removed timezone plumbing stays removed", () => {
    for (const rel of ["web/src/lib/system-settings.ts", "web/src/lib/system-timezone-loader.ts", "web/src/lib/system-timezone-server.ts", "web/src/components/system-timezone-provider.tsx"]) {
        assert.equal(existsSync(url(rel)), false, `${rel} must not exist`);
    }
});
test("web formatters render server-originated offsets and never the browser's zone, with no global zone owner", () => {
    for (const f of ["src/lib/operational/format-time.ts", "src/lib/operational/system-clock.ts"]) {
        const src = code(f);
        assert.doesNotMatch(src, /timeZone:\s*undefined/, `${f}: no implicit viewer zone`);
        assert.doesNotMatch(src, /America\/New_York/, `${f}: no hard-coded substitute zone`);
    }
    for (const f of ["src/lib/operational/format-time.ts", "src/lib/operational/system-clock.ts", "web/src/app/layout.tsx"])
        assert.doesNotMatch(code(f), NO_GLOBAL, `${f}: no injected/global timezone`);
    assert.doesNotMatch(code("src/lib/operational/format-time.ts"), /Intl\.DateTimeFormat|toLocale/, "format-time never goes through the viewer's locale/zone");
    assert.match(code("src/lib/operational/format-time.ts"), /offsetMinutesOf/);
});
test("Dashboard freshness is relative (monotonic) and every snapshot carries the server's stamp, not the browser clock (Task #879, Story #880)", () => {
    const dash = code("web/src/components/dashboard/dashboard-page.tsx");
    assert.doesNotMatch(dash, /setLastUpdated|useState<Date|new Date\(/, "no browser-set refresh time");
    assert.match(dash, /<ScreenFreshness \/>/, "the Dashboard shows the relative 'Updated Ns ago'");
    assert.match(code("src/observability-api/screen-snapshot.ts"), /stamp: \(ms\) => systemTimestamp\(ms\)/, "the snapshot's generatedAt is the server-local ISO (offset included)");
    assert.match(code("src/observability-api/routes/schedulers.ts"), /asOf: systemTimestamp\(\)/, "the API stamps every /schedulers answer with the server-local ISO (offset included)");
});
test("Config shows no timezone control and backup schedule has no timezone field", () => {
    for (const f of ["web/src/components/config/system-settings-card.tsx", "web/src/components/observability/schedule-settings.tsx", "web/src/components/observability/observability-view.tsx", "web/src/components/config/database-backup-card.tsx"]) {
        assert.doesNotMatch(code(f), />\s*Time ?zone|Time zone \(|label="Timezone"|\.timezone\b/i, `${f}: no timezone row/column/field`);
    }
    assert.doesNotMatch(code("web/src/lib/maintenance.ts"), /timezone/i);
    assert.doesNotMatch(code("src/maintenance/schedule.ts"), /timezone/i);
});
test("the root layout has no timezone network/bootstrap dependency", () => {
    const layout = code("web/src/app/layout.tsx");
    assert.doesNotMatch(layout, /await |fetch\(|ensureSystemTimezone/);
});
