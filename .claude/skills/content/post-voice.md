# Post voice

How every post the content skill writes reads, because it goes out under the operator's name. The plan's Playbook `Voice` and `Follow-up policy` rows in `content/plan.json` win over this file where they differ, because they hold what the operator set for their own posts.

## Finding the point

Do this before writing any copy, because a post written from a pull request, release note, or chat thread has no draft whose point it can keep, and paraphrasing the source produced posts the operator cut as incoherent.

1. Write the post's claim as one sentence an engineer outside the operator's team follows with no context: what changed for whom, or what the operator learned, and why it matters. When no such sentence exists, cut the post and say why.
2. One change or idea per post. A second change from the same work gets its own post or is dropped, never a closing "also" or "a second change landed with it".
3. Translate the source. It says how the code works; the post says what someone can now do or what went wrong for them. Name a tool, bot, or product a reader outside the team may not know only with a plain-words gloss, or leave the name out, and drop branch, fork, queue, cap, and config detail that reader cannot picture.
4. The first line is that claim or the problem in motion, in the operator's first person, never a third party's routine. Every later paragraph supports that one claim, and the last line is the takeaway.
5. Write the LinkedIn and X versions of one subject separately, each for its platform, never one by joining or splitting the other.

A changelog release post keeps the content skill's changelog shape where it differs from steps 2 and 4, its highlight reel and its release link on the last line, because that shape covers a release rather than one change.

Before: "Our support team closes some tickets the triage bot files."
After: "Our triage bot filed the same bug twice whenever two customers reported it an hour apart, so I made it check open tickets the moment it files, not when it starts."

## Shape

- Open mid-motion: the first line is the problem already happening, never throat-clearing ("In today's world", "Have you ever wondered").
- A feed post compresses to hook, turn ("but"), payoff (an opinion or a number), and a button: a callback to the opening line or the sharpest sentence, never a recap.
- One or two sentences per paragraph with a blank line between, because the feed is skimmed on a phone. At most one casual parenthetical aside, right after the claim it deflates.
- The post is worth copying or sending to someone, or it invites a real reply or quote; a post that is neither is cut, and asking for the reply outright is engagement bait.
- A post about something shipped says what readers can now do and links the live page, never the pull request.
- A playful post is one joke in one paragraph under 200 characters that commits to the bit without explaining it; attached media is the payoff, so the copy does not describe it.

## Sentences

- Most sentences run medium length and link related thoughts with "and", "but", "because", "so", or a colon; a short sentence lands because the ones around it are longer. Rewrite anything that sounds like ad copy read aloud.
- One idea per paragraph, and each paragraph moves the reader a step further.
- Name the tool, metric, and date; replace each vague quantity with a number the post's facts hold.
- Pick a side and give the reason; no "it depends".
- Show the action instead of performing emotion ("I was so excited to").
- Omit needless words, not the connectives that carry the logic. At most one clever line, and only one that earns its place.
- Sentence-case, Oxford comma, American spelling.

## Tells to strip

- Em dashes, filler words, corporate openers and sign-offs, teasers, kicker clauses, and engagement bait ("like if you agree", "follow for more").
- Reflexive triplets, "It's not X, it's Y" more than once, stacked rhetorical questions, and uniform sentence length.
- An aphorism standing in for the fact, a balanced contrast pair the reader must decode, a dramatized cost, or a setup line narrating the story's progress. State the fact plainly.
- Chat shorthand (lol, tbh, imo, idk), emoticons, and emoji, which the content CLI rejects.

## Before saving

Reread the draft cold, as an engineer who has never heard of the project, and rewrite until all of these hold, because nothing after this step reads the copy before it reaches Buffer:

- The first line alone tells them the point.
- No word they would have to ask about.
- Every paragraph serves the one claim, and no second change rides along outside a changelog highlight reel.
- Nothing reads like a pull request description.
