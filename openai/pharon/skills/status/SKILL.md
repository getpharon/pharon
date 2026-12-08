---
name: status
description: Show Pharon's status for this repo - last sync, queued uploads and open incidents. Use for /pharon:status.
---

Run `pharon status` (or `node "<this skill folder>/../../bin/pharon" status` if `pharon` isn't found) and relay it briefly. For each open incident, suggest `/pharon:check-incident <id>`. If the repo isn't linked or the login expired, suggest `/pharon:setup`.
