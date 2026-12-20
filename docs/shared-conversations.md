# Shared conversations and social drafts

The reader already knows the headline. The first screen of a shared link should give them a useful breakdown, a relevant player to explore when possible, and a way to continue the conversation.

## What to check

- Open the exact `/c/<code>` URL directly, including on a narrow screen. Start at the question with the history panel and walkthrough closed. Keep the first answer readable before a large table. Leave the saved chat intact.
- A matching public card opens the full profile. Back should return to the same conversation. Use the appropriate edition and real ratings. Skip weak matches, including a manager's old playing card in a current team story.
- Up to three related questions let readers take a new angle. Selecting one starts a follow-up in the reader's own chat. Opening the page alone should make no model call. The composer also accepts custom follow-ups.
- App.tsx handles shared entry and routing. ChatHistory.tsx handles reading mode. SharedExplore.tsx renders cards and questions. services/sharedExplore.ts matches public outlines and selects local question templates. scripts/test-reply-blocks.ts covers these rules. Social preview images and page metadata are separate from the in-app layout.
- For deployments, follow CLAUDE.md. Verify the public domain after the AI Studio publish. A local build or GitHub merge alone is insufficient.

## Editorial intent

Write like a football stats account. Give one verified finding in natural language, then link to an actual Futbolpedia conversation that adds a comparison, explanation or concrete examples. A scoring milestone can lead to an opponent breakdown by appearances. Dropped points can lead to the exact matches and how leads changed hands. Read and independently verify the full answer. Drop a weak story instead of filling a quota.

Use original club photography with appropriate rights for social graphics. Preserve the player's face and kit. Use the dark card design, aligned logo, overall, archetype, current potential or prime window, and meaningful strengths. Keep opinions, forced jokes, hype and generic engagement prompts out of the copy.

Default to unscheduled drafts for owner review. Do not infer posting permission from a website deployment or a prior one-off approval. Check the current channel, duplicates and the saved URLs before reporting success. Keep account details, draft links, local assets and run notes in the ignored local handoff.
