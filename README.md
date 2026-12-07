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
- Live read receipts for the latest outgoing message (Sent / Read)
- Responsive conversation list and chat view

No groups, attachments, reactions, or extra settings yet.

## Local development

Use Node.js 22.12 or newer.

1. Install the pinned dependencies with npm.
2. Run the development server with npm run dev.
3. Create a production build with npm run build.

The Supabase URL and publishable key are configured in src/supabase.js. Optional VITE_SUPABASE_URL and VITE_SUPABASE_PUBLISHABLE_KEY environment variables can override them for a local setup.

The browser app uses only the Supabase publishable key. Never put a Supabase secret or service-role key in this repository.

## Supabase

In the Supabase dashboard, open Authentication > URL Configuration. Set the Site URL to `https://bradleysouciercomputer.github.io/MUIMessages/` and add that exact URL (including the trailing slash) to Redirect URLs. New account confirmation requests explicitly use this project-page URL, and Supabase only honors it when it is on the Redirect URLs allow list.

The SQL in supabase/schema.sql documents the MUIMessages database. It creates profiles, one-to-one conversations, messages, per-user conversation read positions, and user blocks, with row-level security on every exposed table. The public avatars Storage bucket accepts JPG, PNG, WebP, and GIF images up to 5 MB; authenticated users can upload or delete objects only in their own user-ID folder, while profile images are publicly viewable by URL. Realtime is enabled for messages, read positions, and block changes. Typing uses private Realtime Presence channels; database policies allow only the two conversation participants to publish or receive presence, unless either person has blocked the other.

Profile rows are created by an Auth trigger. Signed-in users can view public profile details, including usernames, display names, bios, and profile photos; the app cannot read other users' email addresses. Users can update only their own display name, bio, and avatar path. Usernames are immutable: authenticated clients have no UPDATE privilege for that column, and a database trigger rejects username changes even when attempted outside the browser UI. Conversation and message policies restrict reads and writes to conversation participants, and messages can only be sent using the signed-in user's own ID. Users can edit or delete only messages they sent; the update grant is limited to the message body, and edit timestamps are set by a database trigger. Users can see block records involving themselves, create blocks only as the blocker, and remove only blocks they created. Database policies prevent new conversations, message sends, and message edits in either direction while a block exists. Either person can still delete their own old messages, and existing conversation history remains readable. Read-position policies let both participants see receipt status, while each user can only create or update their own read position. The mark-as-read RPC runs as the caller and continues to obey those row-level security policies.

## GitHub Pages

The GitHub Actions workflow builds the Vite app with the repository base path and deploys the dist folder to GitHub Pages.

Repository: https://github.com/bradleysouciercomputer/MUIMessages

Expected site URL: https://bradleysouciercomputer.github.io/MUIMessages/

If the first deployment does not start, check Settings > Pages and set the build and deployment source to GitHub Actions.
