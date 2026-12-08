# MUI Messages

A deliberately small messaging site built with the standard MUI Material components and Supabase.

## First version

- Email and password sign-up / sign-in
- Public usernames (email addresses are not shown to other users)
- Start a one-to-one conversation by username
- Send and receive text messages in real time
- Edit or delete your own messages
- Block or unblock people from a conversation
- Public profiles with editable display names, profile photos, and bios
- Usernames are permanent and cannot be changed
- Blocking prevents new messages, message edits, and typing indicators in either direction
- Live updates when either participant edits or deletes a message
- Live typing indicators in open conversations
- Live online indicators for existing conversation partners
- Live read receipts for the latest outgoing message (Sent / Read)
- Responsive conversation list and chat view

No groups, attachments, or reactions yet.

## Local development

Use Node.js 22.12 or newer.

1. Install the pinned dependencies with npm.
2. Run the development server with npm run dev.
3. Create a production build with npm run build.

The Supabase URL and publishable key are configured in src/supabase.js. Optional VITE_SUPABASE_URL and VITE_SUPABASE_PUBLISHABLE_KEY environment variables can override them for a local setup.

The browser app uses only the Supabase publishable key. Never put a Supabase secret or service-role key in this repository.

## Supabase

In the Supabase dashboard, open Authentication > URL Configuration. Set the Site URL to `https://bradleysouciercomputer.github.io/MUIMessages/` and add that exact URL (including the trailing slash) to Redirect URLs. New account confirmation requests explicitly use this project-page URL, and Supabase only honors it when it is on the Redirect URLs allow list.

The SQL in supabase/schema.sql documents the MUIMessages database. It creates profiles, one-to-one conversations, messages, per-user conversation read positions, and user blocks, with row-level security on every exposed table. The private avatars Storage bucket accepts JPG, PNG, WebP, and GIF images up to 5 MB. Authenticated users can upload or delete objects only in their own user-ID folder; the app downloads avatars through authenticated Storage requests, and Storage RLS blocks retrieval when an avatar owner has blocked the viewer. Realtime is enabled for messages, read positions, profile details, and block changes. Typing indicators use low-latency Broadcast events on the private conversation channel, sending only start/stop changes plus an occasional keepalive while someone continues typing. The receiving side expires stale typing state if a stop event is missed. Online status uses lightweight Presence on each existing private conversation channel, with a single track per active connection; typing never rewrites Presence state. Both features share one database authorization check for conversation membership, active accounts, and blocks in either direction. Online reflects an active Realtime connection rather than recent keyboard activity, and a short offline debounce prevents brief Presence resynchronization from causing a false offline flash. The Settings dialog includes an optional setting to show your own typing animation.

User records are created by an Auth trigger. The `profiles` table exposes only usernames (and internal user IDs); display names, bios, and avatar paths are stored separately in `profile_details`. Row-level security allows a user to read a profile's details only when that profile owner has not blocked them. If the owner has blocked the viewer, the viewer can still look up the username but receives no display name, bio, or avatar path. Users can update only their own display name, bio, and avatar path. Usernames are immutable: authenticated clients have no UPDATE privilege for the username column, and a database trigger rejects username changes even when attempted outside the browser UI. Conversation and message policies restrict reads and writes to conversation participants, and messages can only be sent using the signed-in user's own ID. Users can edit or delete only messages they sent; the update grant is limited to the message body, and edit timestamps are set by a database trigger. Users can see block records involving themselves, create blocks only as the blocker, and remove only blocks they created. Blocking is reciprocal in effect: either participant can block the other even after being blocked first, and a block from either side prevents new conversations, message sends, and message edits in either direction. A blocked viewer cannot retrieve the blocker's profile details or avatar through the database or Storage APIs; if both users block each other, each can see only the other's username. Either person can still delete their own old messages, and existing conversation history remains readable. Read-position policies let both participants see receipt status, while each user can only create or update their own read position. The mark-as-read RPC runs as the caller and continues to obey those row-level security policies.

## Account deletion

Users can permanently delete their accounts from Settings. The server verifies the signed-in user and requires the exact username as confirmation, removes all avatar files from that user's private Storage folder, then hard-deletes the Supabase Auth user. A database trigger removes profile details, blocks, and read receipts while preserving the username-only profile identity and every existing conversation/message. The username remains reserved. Deleted accounts cannot sign in, create conversations, send messages, edit messages, update read receipts, or publish online status and typing indicators; other participants can still read the preserved conversation history.

## GitHub Pages

The GitHub Actions workflow builds the Vite app with the repository base path and deploys the dist folder to GitHub Pages.

Repository: https://github.com/bradleysouciercomputer/MUIMessages

Expected site URL: https://bradleysouciercomputer.github.io/MUIMessages/

If the first deployment does not start, check Settings > Pages and set the build and deployment source to GitHub Actions.


## Message photos

Messages support one still photo per message, with optional text. The composer accepts JPG, PNG, and WebP source images; the browser validates the file signature, rejects animated PNG/WebP, decodes the image, and re-encodes it as JPEG before upload. Only JPEG files up to 10 MB are stored. Uploads pass through the authenticated `upload-message-photo` Edge Function; authenticated clients cannot upload directly to the private Storage bucket. The bucket also restricts MIME type and size. Photo reads require an existing message attachment and conversation membership. Deleting a message also attempts to remove its photo from Storage.
