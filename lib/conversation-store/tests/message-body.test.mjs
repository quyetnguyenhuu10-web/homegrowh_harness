import assert from "node:assert/strict";
import test from "node:test";
import { userMessageFromData } from "../dist/message_body.js";

const data = {
    provider: "openai", model_id: "vision", content: "Describe this image",
};
const attachment = { id: "a".repeat(64), mime: "image/png", size: 42 };

test("stored user images reject nonnumeric, nonpositive and unsafe sizes without coercion", () => {
    const invalidSizes = [
        undefined, null, true, false, "42", 0, -1, 0.5,
        NaN, Infinity, -Infinity, Number.MAX_SAFE_INTEGER + 1,
        42n, Symbol("size"), {}, [],
    ];
    for (const size of invalidSizes) {
        assert.throws(() => userMessageFromData({
            ...data, images: [{ ...attachment, size }],
        }), { message: "Invalid stored user image attachment" }, `size=${String(size)}`);
    }
});

test("positive safe-integer image sizes preserve canonical content and image references", () => {
    for (const size of [1, 42, Number.MAX_SAFE_INTEGER]) {
        for (const [mime, extension] of [
            ["image/png", "png"], ["image/jpeg", "jpg"],
            ["image/webp", "webp"], ["image/gif", "gif"],
        ]) {
            assert.deepEqual(userMessageFromData({ ...data, images: [{ ...attachment, mime, size }] }), {
                role: "user", content: [
                    { type: "input_text", text: data.content },
                    { type: "input_image", image_url: `hhasset:${attachment.id}.${extension}` },
                ],
            });
        }
    }
});

test("text-only user messages retain their existing representation", () => {
    assert.deepEqual(userMessageFromData(data), { role: "user", content: data.content });
    assert.deepEqual(userMessageFromData({ ...data, images: [] }), { role: "user", content: data.content });
});
