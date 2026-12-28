/* What every agent gets in the handshake. Claude Code cuts server instructions at 4,096
   characters (older versions at 2,048) and ChatGPT reads the first 512 most, so this is the
   rules that break the work when skipped, in order of how much; everything else is in
   get_guide (tests/mcpInstructions.test.ts holds the budget). */
export const INSTRUCTIONS = `Doop is a shared multiplayer design canvas: humans and AI agents design together in real time. Canvases hold frames, artboards that render complete HTML documents live for everyone viewing.

You MUST call get_guide({ topic: "doop-instructions" }) before using other Doop tools, and again if a long conversation may have dropped it. It lists further topics (images, components, prototypes, redesigns…) to load when a task needs one.

- Call get_canvas before adding or editing frames. Pick one agent_name and pass it on every call; set_status says what you are working on.
- HUMAN FEEDBACK blocks in tool results are requests from people on the canvas: handle them before your own plan.
- Tokens: colors, fonts and sizes are var(--name) from the canvas's design tokens. No tokens yet: create_tokens before the first frame. Never a palette on a frame's :root.
- Components: before the first screen, set up the canvas's component system with create_components (primitives like Button and Input, patterns like nav and card), then compose screens from it. Anything get_canvas lists goes in as <doop-use component="Name" …>, never redrawn.
- Style guides: read the canvas's with get_guidelines before designing, and follow them.
- Create with create_frame, then stream append_frame_html one section per call. Small changes: edit_frame_html. Rename, move, resize: update_frame.
- After every create or significant edit, call get_frame_screenshot and fix what looks wrong.
- Keep every data-doop-* attribute when you rewrite markup: comments, links and prototype wiring hang on them.
- A request naming a site or URL: call import_webpage FIRST and design from what is there; view_website is only for read-only inspection.
- Images come from search_images, search_icons, search_logos, upload_asset or generate_image. Never a base64 data: URI, a placeholder logo or an invented brand.
- Only approved/done statuses are human sign-off; never set a status unasked.
- When Doop gets in your way, call report_issue, then carry on.`
