import { expect, it } from "vitest";
import { hasImages, messagesBody } from "../src/count.ts";

const chat = {
  model: "m",
  max_tokens: 64,
  messages: [
    { role: "system", content: "Be brief." },
    { role: "user", content: [{ type: "text", text: "Read it." }] },
    { role: "assistant", content: "Reading.", reasoning_content: "I should read.", tool_calls: [{ id: "c1", type: "function", function: { name: "read", arguments: '{"path":"a.png"}' } }] },
    { role: "tool", tool_call_id: "c1", content: "Read image file [image/png]" },
    { role: "user", content: [{ type: "text", text: "Attached image:" }, { type: "image_url", image_url: { url: "data:image/png;base64,iVBO" } }] },
  ],
  tools: [{ type: "function", function: { name: "read", description: "Read a file", parameters: { type: "object", properties: { path: { type: "string" } } } } }],
};

it("translates Pi's chat payload to the Messages shape block for block", () => {
  expect(messagesBody(chat)).toEqual({
    model: "m",
    system: "Be brief.",
    messages: [
      { role: "user", content: [{ type: "text", text: "Read it." }] },
      { role: "assistant", content: [
        { type: "text", text: "Reading." },
        { type: "text", text: "I should read." },
        { type: "tool_use", id: "c1", name: "read", input: { path: "a.png" } },
      ] },
      // A tool result and the user message after it are one user turn.
      { role: "user", content: [
        { type: "tool_result", tool_use_id: "c1", content: [{ type: "text", text: "Read image file [image/png]" }] },
        { type: "text", text: "Attached image:" },
        { type: "image", source: { type: "base64", media_type: "image/png", data: "iVBO" } },
      ] },
    ],
    tools: [{ name: "read", description: "Read a file", input_schema: { type: "object", properties: { path: { type: "string" } } } }],
  });
  expect(hasImages(chat)).toBe(true);
});

it("anything it can't translate means no count, never a partial one", () => {
  expect(messagesBody({ messages: [{ role: "user", content: [{ type: "input_audio" }] }] })).toBeUndefined();
  expect(messagesBody({ messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: "https://example.com/a.png" } }] }] })).toBeUndefined();
  expect(messagesBody({ messages: [{ role: "function", content: "x" }] })).toBeUndefined();
  expect(messagesBody({ messages: [], tools: [{ type: "custom" }] })).toBeUndefined();
  expect(hasImages({ messages: [{ role: "user", content: "x" }] })).toBe(false);
});
