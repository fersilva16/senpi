import assert from "node:assert";
import { describe, it } from "node:test";
import { renderEditorLine } from "../src/components/editor-line-render.ts";

describe("renderEditorLine cursor", () => {
	it("emits the cursor marker inside the text when the hardware cursor is shown", () => {
		const { text } = renderEditorLine({
			text: "hello",
			mentions: [],
			mentionStyle: (part) => part,
			cursor: { pos: 2, marker: "<C>", drawFakeCursor: false },
			firstGrapheme: (part) => part.slice(0, 1),
		});

		assert.ok(text.startsWith("he<C>"), text);
	});
});
