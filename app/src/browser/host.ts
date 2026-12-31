// The only owner of the persistent profile. Playwright drives Chrome through a pipe: no debugging port exists.
import { mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import { chromium, type BrowserContext, type Page } from "playwright";
import type { TabInfo } from "./protocol.ts";

/** For this long after the owner clicks or types in the view, nobody else drives. */
const OWNER_QUIET_MS = 30_000;

/** `sandbox` is off only for tests run as root in a CI container, where Chrome cannot sandbox itself. */
type HostSettings = { profileDir: string; headless: boolean; sandbox?: boolean };

export function launchOptions({ headless, sandbox = true }: { headless: boolean; sandbox?: boolean }): NonNullable<Parameters<typeof chromium.launchPersistentContext>[1]> {
  // The last two keep sites from being told the browser is driven (navigator.webdriver), at the owner's request.
  return {
    channel: "chrome",
    headless,
    viewport: null,
    chromiumSandbox: sandbox,
    ignoreDefaultArgs: ["--enable-automation"],
    args: ["--window-size=1280,900", "--disable-blink-features=AutomationControlled"],
  };
}

/** Chrome refuses a profile locked under another host name, which is what a recreated container leaves behind. */
export function releaseProfileLock(profileDir: string): void {
  for (const name of ["SingletonLock", "SingletonCookie", "SingletonSocket"]) rmSync(path.join(profileDir, name), { force: true });
}

export class BrowserError extends Error {
  readonly status: number;

  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
    this.name = "BrowserError";
  }
}

export class BrowserHost {
  private context?: Promise<BrowserContext>;
  /** Most recently used last. */
  private readonly recent: Page[] = [];
  private readonly listeners = new Set<() => void>();
  private ownerAt = 0;
  /** What the person was asked to do and has not marked as done. */
  question?: string;

  private readonly settings: HostSettings;

  constructor(settings: HostSettings) {
    this.settings = settings;
  }

  /** The tab in use; starts the browser when it is not running. */
  async page(): Promise<Page> {
    const context = await this.start();
    return this.recent.at(-1) ?? context.newPage();
  }

  async tabs(): Promise<TabInfo[]> {
    const active = await this.page();
    return Promise.all(active.context().pages().map(async (page, index) => ({ index, url: page.url(), title: await page.title().catch(() => ""), active: page === active })));
  }

  /** Calls back when the tab in use, or what a tab shows, changes. */
  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  ownerActed(): void {
    this.ownerAt = Date.now();
  }

  ownerIsUsing(): boolean {
    return Date.now() - this.ownerAt < OWNER_QUIET_MS;
  }

  ask(question: string): void {
    this.question = question;
    this.changed();
  }

  /** The person is done: whoever was waiting may drive again. */
  answer(): void {
    this.question = undefined;
    this.ownerAt = 0;
    this.changed();
  }

  async select(index: number): Promise<void> {
    const page = (await this.page()).context().pages()[index];
    if (!page) throw new BrowserError("no such tab");
    this.forget(page);
    this.recent.push(page);
    this.changed();
  }

  async newTab(): Promise<void> {
    await (await this.start()).newPage();
  }

  /** The last tab is replaced, so the browser stays open. */
  async closeTab(): Promise<void> {
    const page = await this.page();
    if (page.context().pages().length === 1) await page.context().newPage();
    await page.close();
  }

  async goto(url: string): Promise<void> {
    if (!URL.canParse(url) || !/^https?:$/.test(new URL(url).protocol)) throw new BrowserError("only http and https addresses can be opened");
    await (await this.page()).goto(url, { waitUntil: "domcontentloaded" });
  }

  async close(): Promise<void> {
    this.listeners.clear(); // a watcher must not reopen what is being closed
    const context = this.context;
    this.context = undefined;
    await (await context)?.close();
  }

  private start(): Promise<BrowserContext> {
    this.context ??= this.launch().catch((error) => {
      this.context = undefined;
      throw error;
    });
    return this.context;
  }

  private async launch(): Promise<BrowserContext> {
    mkdirSync(this.settings.profileDir, { recursive: true, mode: 0o700 });
    const context = await chromium.launchPersistentContext(this.settings.profileDir, launchOptions(this.settings));
    this.recent.length = 0;
    context.pages().forEach((page) => this.follow(page));
    context.on("page", (page) => this.follow(page));
    context.on("close", () => {
      this.context = undefined;
      this.changed();
    });
    return context;
  }

  /** A new tab, opened by the site or by anyone driving, becomes the one in use. */
  private follow(page: Page): void {
    this.recent.push(page);
    page.on("filechooser", () => { /* a native file dialog would be invisible in the view and block the page */ });
    page.on("framenavigated", (frame) => { if (frame === page.mainFrame()) this.changed(); });
    page.on("domcontentloaded", () => this.changed());
    page.on("close", () => {
      this.forget(page);
      this.changed();
    });
    this.changed();
  }

  private forget(page: Page): void {
    const at = this.recent.indexOf(page);
    if (at >= 0) this.recent.splice(at, 1);
  }

  private changed(): void {
    for (const listener of this.listeners) listener();
  }
}
