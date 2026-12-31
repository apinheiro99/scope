// What the owner does in the view, done on the page.
import { z } from "zod";
import type { OwnerInput } from "./protocol.ts";
import { BrowserError, type BrowserHost } from "./host.ts";

const point = { x: z.number(), y: z.number() };
const button = z.enum(["left", "middle", "right"]).optional();

const ownerInput: z.ZodType<OwnerInput> = z.union([
  z.object({ type: z.literal("mouse"), action: z.enum(["move", "down", "up"]), ...point, button, clicks: z.number().int().min(1).max(3).optional() }),
  z.object({ type: z.literal("wheel"), ...point, dx: z.number(), dy: z.number() }),
  z.object({ type: z.literal("key"), key: z.string().min(1).max(40) }),
  z.object({ type: z.enum(["text", "paste"]), text: z.string() }),
  z.object({ type: z.literal("nav"), action: z.enum(["back", "forward", "reload", "newtab", "closetab"]) }),
  z.object({ type: z.literal("nav"), action: z.literal("goto"), url: z.string() }),
  z.object({ type: z.literal("nav"), action: z.literal("tab"), index: z.number().int().min(0) }),
  z.object({ type: z.literal("answered") }),
]);

export async function applyOwnerInput(host: BrowserHost, body: unknown): Promise<void> {
  const parsed = ownerInput.safeParse(body);
  if (!parsed.success) throw new BrowserError("unknown input");
  const input = parsed.data;
  if (input.type === "answered") return host.answer();
  // The pointer passing over the view is not the owner using the browser.
  if (!(input.type === "mouse" && input.action === "move")) host.ownerActed();
  const page = await host.page();
  switch (input.type) {
    case "mouse": {
      await page.mouse.move(input.x, input.y);
      if (input.action !== "move") await page.mouse[input.action]({ button: input.button, clickCount: input.clicks });
      return;
    }
    case "wheel":
      await page.mouse.move(input.x, input.y);
      return page.mouse.wheel(input.dx, input.dy);
    case "key":
      return page.keyboard.press(input.key);
    case "text":
      return page.keyboard.type(input.text);
    case "paste":
      return page.keyboard.insertText(input.text);
    case "nav":
      switch (input.action) {
        case "goto": return host.goto(input.url);
        case "tab": return host.select(input.index);
        case "newtab": return host.newTab();
        case "closetab": return host.closeTab();
        case "back": await page.goBack({ waitUntil: "domcontentloaded" }); return;
        case "forward": await page.goForward({ waitUntil: "domcontentloaded" }); return;
        case "reload": await page.reload({ waitUntil: "domcontentloaded" }); return;
      }
  }
}
