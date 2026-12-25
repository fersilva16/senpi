import type { InlineExtension } from "../core/extensions/types.ts";
import socketExtension from "./socket.ts";
import htmlRenderExtension from "./html-render/index.ts";

export const builtInExtensions: InlineExtension[] = [
	{ name: "socket", factory: socketExtension, builtin: true },
	{
		name: "html-render",
		host: true,
		hidden: true,
		factory: htmlRenderExtension,
	},
];
