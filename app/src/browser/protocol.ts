// What travels between the Browser screen and the browser process.
export interface TabInfo { index: number; url: string; title: string; active: boolean }

/** A picture of the tab in use; width and height are the page's own size. */
export interface Frame { image: string; width: number; height: number }

export type MouseButton = "left" | "middle" | "right";

export type OwnerInput =
  | { type: "mouse"; action: "move" | "down" | "up"; x: number; y: number; button?: MouseButton; clicks?: number }
  | { type: "wheel"; x: number; y: number; dx: number; dy: number }
  | { type: "key"; key: string }
  | { type: "text" | "paste"; text: string }
  | { type: "nav"; action: "back" | "forward" | "reload" | "newtab" | "closetab" }
  | { type: "nav"; action: "goto"; url: string }
  | { type: "nav"; action: "tab"; index: number }
  | { type: "answered" };
