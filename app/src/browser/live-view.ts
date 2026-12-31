// Pictures of the tab in use for whoever is watching. A page allows one screencast, so all viewers share it.
import type { Page } from "playwright";
import type { Frame } from "./protocol.ts";
import type { BrowserHost } from "./host.ts";

type Viewer = (frame: Frame) => void;

export class LiveView {
  private readonly viewers = new Set<Viewer>();
  private page?: Page;
  private last?: Frame;
  private switching = Promise.resolve();

  private readonly host: BrowserHost;

  constructor(host: BrowserHost) {
    this.host = host;
    host.onChange(() => this.sync());
  }

  watch(viewer: Viewer): () => void {
    this.viewers.add(viewer);
    if (this.last) viewer(this.last);
    this.sync();
    return () => {
      this.viewers.delete(viewer);
      this.sync();
    };
  }

  /** One switch at a time: a screencast cannot be started while another is being stopped. */
  private sync(): void {
    this.switching = this.switching.then(() => this.follow()).catch((error) => console.error("browser: live view:", error.message));
  }

  private async follow(): Promise<void> {
    const wanted = this.viewers.size ? await this.host.page() : undefined;
    if (wanted === this.page) return;
    await this.page?.screencast.stop().catch(() => { /* the tab is gone */ });
    this.page = this.last = undefined;
    if (!wanted) return;
    await wanted.bringToFront();
    await wanted.screencast.start({
      size: { width: 1600, height: 1200 },
      quality: 70,
      onFrame: ({ data, viewportWidth, viewportHeight }) => {
        this.last = { image: data.toString("base64"), width: viewportWidth, height: viewportHeight };
        for (const viewer of this.viewers) viewer(this.last);
      },
    });
    this.page = wanted;
  }
}
