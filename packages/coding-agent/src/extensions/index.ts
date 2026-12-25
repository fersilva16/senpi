import type { InlineExtension } from "../core/extensions/types.ts";
import socketExtension from "./socket.ts";

export const builtInExtensions: InlineExtension[] = [{ name: "socket", factory: socketExtension, builtin: true }];
