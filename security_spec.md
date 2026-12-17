# JARVIS Security Specification (Phase 0)

## 1. Data Invariants
1. Every document under `/users/{userId}` and its subcollections (`tasks`, `notes`, `events`, `files`) is strictly isolated to the authenticated, email-verified owner (`request.auth.uid == userId && request.auth.token.email_verified == true`).
2. Every document ID (`userId`, `taskId`, `noteId`, `eventId`, `fileId`) must match `^[a-zA-Z0-9_\-]+$` and be at most 128 characters.
3. Immutable ownership (`uid` / `ownerId`) and creation timestamps (`createdAt`) cannot be modified after creation.
4. Server timestamps (`request.time`) are enforced on `createdAt` (create) and `updatedAt` (create and update).
5. All strings and numbers enforce strict schema bounds matching `firebase-blueprint.json`.
6. No client-side role escalation fields (`isAdmin`, `role`) are accepted in any schema.

## 2. The Dirty Dozen Adversarial Payloads
1. Unauthenticated read of `/users/userA`. -> PERMISSION_DENIED
2. Cross-user read of `/users/userA/notes/note1` by `userB`. -> PERMISSION_DENIED
3. Unverified email (`email_verified: false`) writing `/users/userA/tasks/t1`. -> PERMISSION_DENIED
4. Identity spoofing: `userB` creating `/users/userB/tasks/t1` with `ownerId: "userA"`. -> PERMISSION_DENIED
5. Shadow field injection: creating task with extra `{ isAdmin: true }`. -> PERMISSION_DENIED
6. Oversized string poisoning: note `content` exceeding 4000 chars. -> PERMISSION_DENIED
7. Path ID poisoning: document ID containing invalid characters or >128 chars. -> PERMISSION_DENIED
8. Immutable `createdAt` tampering on update. -> PERMISSION_DENIED
9. Immutable `ownerId` transfer on update. -> PERMISSION_DENIED
10. Client-forged `updatedAt` timestamp not equal to `request.time`. -> PERMISSION_DENIED
11. Invalid enum value (e.g. task `priority: "critical"` or note `category: "admin"`). -> PERMISSION_DENIED
12. Unscoped collection group or root collection write (`/tasks/t1`). -> PERMISSION_DENIED
