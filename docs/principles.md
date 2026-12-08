# Principles

Design rules every repo follows. Each repo's `AGENTS.md` points here; read these before designing a change.

1. **Show it disabled, don't hide it.** When something can't work right now, show it disabled with the reason instead of leaving it out. A missing control tells people nothing, and tells reviewers and testers even less: they can't check what they can't see.

   Example: hiding by environment. A feature should look and behave the same in production, `.dev`, Previews and localhost. If it can't work somewhere, such as a missing key or an outside service a Preview can't reach, it shows disabled there. Hidden-by-environment UI makes Previews and localhost misrepresent what production shows, so those differences are only found after deploy.

   Exception: an effect that must not happen outside production, such as real email, real payments or analytics events, is still guarded. Its controls still show, and say why they're off.

   Decided in [DO-2046](https://linear.app/mcwestling/issue/DO-2046).
