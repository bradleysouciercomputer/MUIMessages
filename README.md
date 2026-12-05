# MUI Messages

A deliberately small messaging site built with the standard MUI Material components and Supabase.

## First version

- Email and password sign-up / sign-in
- Public usernames (email addresses are not shown to other users)
- Start a one-to-one conversation by username
- Send and receive text messages in real time
- Responsive conversation list and chat view

No groups, attachments, reactions, read receipts, or extra settings yet.

## Local development

Use Node.js 22.12 or newer.

1. Install the pinned dependencies with npm.
2. Run the development server with npm run dev.
3. Create a production build with npm run build.

The Supabase URL and publishable key are configured in src/supabase.js. Optional VITE_SUPABASE_URL and VITE_SUPABASE_PUBLISHABLE_KEY environment variables can override them for a local setup.

The browser app uses only the Supabase publishable key. Never put a Supabase secret or service-role key in this repository.

## Supabase

In the Supabase dashboard, open Authentication > URL Configuration. Set the Site URL to `https://bradleysouciercomputer.github.io/MUIMessages/` and add that exact URL (including the trailing slash) to Redirect URLs. New account confirmation requests explicitly use this project-page URL, and Supabase only honors it when it is on the Redirect URLs allow list.

The SQL in supabase/schema.sql is the schema applied to the MUIMessages Supabase project. It creates profiles, one-to-one conversations, and messages, enables row-level security on every exposed table, and enables Realtime for messages.

Profile rows are created by an Auth trigger. The app can read usernames and display names after sign-in; it cannot read other users' email addresses. Conversation and message policies restrict reads and writes to conversation participants, and messages can only be sent using the signed-in user's own ID.

## GitHub Pages

The GitHub Actions workflow builds the Vite app with the repository base path and deploys the dist folder to GitHub Pages.

Repository: https://github.com/bradleysouciercomputer/MUIMessages

Expected site URL: https://bradleysouciercomputer.github.io/MUIMessages/

If the first deployment does not start, check Settings > Pages and set the build and deployment source to GitHub Actions.
