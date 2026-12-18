import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Alert,
  Avatar,
  Badge,
  Box,
  Button,
  ButtonBase,
  CircularProgress,
  CssBaseline,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  Divider,
  IconButton,
  List,
  ListItemAvatar,
  ListItemButton,
  ListItemText,
  Menu,
  MenuItem,
  Paper,
  Stack,
  Switch,
  FormControlLabel,
  TextField,
  Toolbar,
  Tooltip,
  Typography
} from "@mui/material";
import AddIcon from "@mui/icons-material/Add";
import GroupAddOutlinedIcon from "@mui/icons-material/GroupAddOutlined";
import GroupOutlinedIcon from "@mui/icons-material/GroupOutlined";
import AddPhotoAlternateOutlinedIcon from "@mui/icons-material/AddPhotoAlternateOutlined";
import ArrowBackIcon from "@mui/icons-material/ArrowBack";
import ForumOutlinedIcon from "@mui/icons-material/ForumOutlined";
import LogoutIcon from "@mui/icons-material/Logout";
import MoreVertIcon from "@mui/icons-material/MoreVert";
import EditOutlinedIcon from "@mui/icons-material/EditOutlined";
import DeleteIcon from "@mui/icons-material/Delete";
import CloseIcon from "@mui/icons-material/Close";
import SendIcon from "@mui/icons-material/Send";
import DarkModeOutlinedIcon from "@mui/icons-material/DarkModeOutlined";
import LightModeOutlinedIcon from "@mui/icons-material/LightModeOutlined";
import SettingsOutlinedIcon from "@mui/icons-material/SettingsOutlined";
import { createTheme, ThemeProvider } from "@mui/material/styles";
import { supabase } from "./supabase";


const MESSAGE_PHOTO_BUCKET = "message-photos";
const GROUP_PHOTO_BUCKET = "group-photos";
const MESSAGE_PHOTO_MAX_BYTES = 10 * 1024 * 1024;
const MESSAGE_PHOTO_SOURCE_MAX_BYTES = 16 * 1024 * 1024;


function asciiAt(bytes, offset, length) {
  return String.fromCharCode(...bytes.subarray(offset, offset + length));
}

function detectPhotoMime(bytes) {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    asciiAt(bytes, 1, 3) === "PNG" &&
    bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a
  ) return "image/png";
  if (bytes.length >= 12 && asciiAt(bytes, 0, 4) === "RIFF" && asciiAt(bytes, 8, 4) === "WEBP") {
    return "image/webp";
  }
  return null;
}

function hasPngAnimationChunk(bytes) {
  let offset = 8;
  while (offset + 12 <= bytes.length) {
    const length = (
      (bytes[offset] << 24) |
      (bytes[offset + 1] << 16) |
      (bytes[offset + 2] << 8) |
      bytes[offset + 3]
    ) >>> 0;
    const chunkType = asciiAt(bytes, offset + 4, 4);
    if (chunkType === "acTL") return true;
    if (length > bytes.length - offset - 12) return false;
    offset += 12 + length;
    if (chunkType === "IEND") break;
  }
  return false;
}

function hasWebpAnimation(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 12;
  while (offset + 8 <= bytes.length) {
    const chunkType = asciiAt(bytes, offset, 4);
    const chunkLength = view.getUint32(offset + 4, true);
    if (chunkType === "ANIM" || chunkType === "ANMF") return true;
    if (chunkType === "VP8X" && offset + 8 < bytes.length && (bytes[offset + 8] & 0x02) !== 0) {
      return true;
    }
    if (chunkLength > bytes.length - offset - 8) return false;
    offset += 8 + chunkLength + (chunkLength % 2);
  }
  return false;
}

async function prepareMessagePhoto(file) {
  if (!(file instanceof File)) throw new Error("Choose a photo to send.");
  if (!["image/jpeg", "image/png", "image/webp"].includes(file.type)) {
    throw new Error("Only JPG, PNG, and WebP photos are allowed. Other media and files are not accepted.");
  }
  if (file.size <= 0 || file.size > MESSAGE_PHOTO_SOURCE_MAX_BYTES) {
    throw new Error("Choose a photo that is 16 MB or smaller.");
  }

  const bytes = new Uint8Array(await file.arrayBuffer());
  const detectedMime = detectPhotoMime(bytes);
  if (!detectedMime || detectedMime !== file.type) {
    throw new Error("This file does not match a supported photo format.");
  }
  if (detectedMime === "image/png" && hasPngAnimationChunk(bytes)) {
    throw new Error("Animated images are not accepted. Choose a still photo.");
  }
  if (detectedMime === "image/webp" && hasWebpAnimation(bytes)) {
    throw new Error("Animated images are not accepted. Choose a still photo.");
  }
  if (typeof createImageBitmap !== "function") {
    throw new Error("This browser cannot securely process photos. Try a newer browser.");
  }

  let bitmap;
  try {
    bitmap = await createImageBitmap(file);
    if (
      !bitmap.width || !bitmap.height ||
      bitmap.width > 12000 || bitmap.height > 12000 ||
      bitmap.width * bitmap.height > 40000000
    ) {
      throw new Error("This photo is too large to process. Use an image under 40 megapixels.");
    }

    const canvas = document.createElement("canvas");
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    const context = canvas.getContext("2d");
    if (!context) throw new Error("This photo couldn't be processed.");

    // Re-encoding strips metadata and any non-image payload from the source file.
    context.fillStyle = "#ffffff";
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(bitmap, 0, 0);

    const jpegBlob = await new Promise((resolve, reject) => {
      canvas.toBlob((blob) => {
        if (blob) resolve(blob);
        else reject(new Error("This photo couldn't be converted for sending."));
      }, "image/jpeg", 0.88);
    });
    if (jpegBlob.size <= 0 || jpegBlob.size > MESSAGE_PHOTO_MAX_BYTES) {
      throw new Error("The processed photo must be 10 MB or smaller.");
    }
    return new File([jpegBlob], "photo.jpg", { type: "image/jpeg", lastModified: Date.now() });
  } finally {
    if (bitmap) bitmap.close();
  }
}


async function prepareGroupPhoto(file) {
  if (!(file instanceof File)) throw new Error("Choose a group photo.");
  if (!["image/jpeg", "image/png", "image/webp"].includes(file.type)) {
    throw new Error("Choose a JPG, PNG, or WebP image.");
  }
  if (file.size <= 0 || file.size > MESSAGE_PHOTO_SOURCE_MAX_BYTES) {
    throw new Error("Choose an image that is 16 MB or smaller.");
  }

  const bytes = new Uint8Array(await file.arrayBuffer());
  const detectedMime = detectPhotoMime(bytes);
  if (!detectedMime || detectedMime !== file.type) {
    throw new Error("This file does not match a supported image format.");
  }
  if (detectedMime === "image/png" && hasPngAnimationChunk(bytes)) {
    throw new Error("Animated images are not accepted. Choose a still photo.");
  }
  if (detectedMime === "image/webp" && hasWebpAnimation(bytes)) {
    throw new Error("Animated images are not accepted. Choose a still photo.");
  }
  if (typeof createImageBitmap !== "function") {
    throw new Error("This browser cannot securely process images. Try a newer browser.");
  }

  let bitmap;
  try {
    bitmap = await createImageBitmap(file);
    if (
      !bitmap.width || !bitmap.height ||
      bitmap.width > 12000 || bitmap.height > 12000 ||
      bitmap.width * bitmap.height > 40000000
    ) {
      throw new Error("This image is too large to process. Use an image under 40 megapixels.");
    }

    const side = Math.min(bitmap.width, bitmap.height);
    const sourceX = Math.floor((bitmap.width - side) / 2);
    const sourceY = Math.floor((bitmap.height - side) / 2);
    const canvas = document.createElement("canvas");
    canvas.width = 512;
    canvas.height = 512;
    const context = canvas.getContext("2d");
    if (!context) throw new Error("This image couldn't be processed.");

    context.fillStyle = "#ffffff";
    context.fillRect(0, 0, 512, 512);
    context.drawImage(bitmap, sourceX, sourceY, side, side, 0, 0, 512, 512);

    const jpegBlob = await new Promise((resolve, reject) => {
      canvas.toBlob((blob) => {
        if (blob) resolve(blob);
        else reject(new Error("This image couldn't be converted."));
      }, "image/jpeg", 0.86);
    });
    if (jpegBlob.size <= 0 || jpegBlob.size > 2 * 1024 * 1024) {
      throw new Error("The processed group photo must be 2 MB or smaller.");
    }
    return new File([jpegBlob], "group-photo.jpg", { type: "image/jpeg", lastModified: Date.now() });
  } finally {
    if (bitmap) bitmap.close();
  }
}

function MessagePhoto({ path, onOpen }) {
  const [signedUrl, setSignedUrl] = useState("");
  const [loadError, setLoadError] = useState(false);
  const [retry, setRetry] = useState(0);

  useEffect(() => {
    let active = true;
    setSignedUrl("");
    setLoadError(false);
    supabase.storage.from(MESSAGE_PHOTO_BUCKET).createSignedUrl(path, 3600)
      .then(({ data, error }) => {
        if (!active) return;
        if (error || !data?.signedUrl) setLoadError(true);
        else setSignedUrl(data.signedUrl);
      })
      .catch(() => {
        if (active) setLoadError(true);
      });
    return () => { active = false; };
  }, [path, retry]);

  if (loadError) {
    return <Typography variant="caption" color="text.secondary">This photo couldn't be loaded.</Typography>;
  }
  if (!signedUrl) return <CircularProgress size={20} aria-label="Loading photo" />;

  return (
    <ButtonBase
      onClick={() => onOpen(signedUrl)}
      aria-label="Open shared photo"
      sx={{ display: "block", overflow: "hidden", borderRadius: 1, maxWidth: "100%" }}
    >
      <Box
        component="img"
        src={signedUrl}
        alt="Shared photo"
        onError={() => {
          if (retry < 1) setRetry((current) => current + 1);
          else setLoadError(true);
        }}
        sx={{
          display: "block",
          width: "100%",
          maxWidth: 360,
          maxHeight: 320,
          objectFit: "contain",
          borderRadius: 1
        }}
      />
    </ButtonBase>
  );
}


async function readFunctionErrorMessage(error, fallback) {
  let message = error?.message || fallback;
  const response = error?.context;
  if (response && typeof response.clone === "function") {
    try {
      const body = await response.clone().json();
      if (typeof body?.error === "string") message = body.error;
    } catch {
      // Keep the SDK message when no JSON response body is available.
    }
  }
  return message;
}

function initials(value) {
  return (value || "?")
    .trim()
    .split(/\s+/)
    .slice(0, 2)
    .map((part) => part[0] || "")
    .join("")
    .toUpperCase();
}

function useAvatarUrl(path) {
  const [avatar, setAvatar] = useState({ path: null, url: "" });

  useEffect(() => {
    let active = true;
    let objectUrl = null;

    async function loadAvatar() {
      if (!path) {
        setAvatar({ path, url: "" });
        return;
      }

      const { data, error } = await supabase.storage
        .from("avatars")
        .download(path);

      if (!active) return;
      if (error || !data) {
        setAvatar({ path, url: "" });
        return;
      }

      objectUrl = URL.createObjectURL(data);
      setAvatar({ path, url: objectUrl });
    }

    loadAvatar().catch(() => {
      if (active) setAvatar({ path, url: "" });
    });

    return () => {
      active = false;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [path]);

  // Never render a previous person's cached image while a different path loads.
  return avatar.path === path ? avatar.url : "";
}

function ProfileAvatar({ profile, sx, avatarUrl }) {
  const loadedUrl = useAvatarUrl(avatarUrl === undefined ? profile?.avatar_path : null);
  const url = avatarUrl === undefined ? loadedUrl : avatarUrl;

  return (
    <Avatar src={url || undefined} sx={sx}>
      {initials(profile?.display_name || profile?.username)}
    </Avatar>
  );
}

function PresenceAvatar({ profile, online = false, sx, avatarUrl }) {
  return (
    <Badge
      overlap="circular"
      variant="dot"
      color="success"
      invisible={!online}
      anchorOrigin={{ vertical: "bottom", horizontal: "right" }}
      sx={{
        "& .MuiBadge-badge": {
          width: 10,
          height: 10,
          minWidth: 10,
          border: "2px solid",
          borderColor: "background.paper"
        }
      }}
    >
      <ProfileAvatar profile={profile} sx={sx} avatarUrl={avatarUrl} />
    </Badge>
  );
}


function GroupPhotoAvatar({ photoPath, size = 40 }) {
  const [imageUrl, setImageUrl] = useState("");

  useEffect(() => {
    let active = true;
    let objectUrl = null;
    setImageUrl("");

    if (!photoPath) return () => { active = false; };

    supabase.storage.from(GROUP_PHOTO_BUCKET).download(photoPath)
      .then(({ data, error }) => {
        if (error || !data) throw error || new Error("Group photo unavailable.");
        objectUrl = URL.createObjectURL(data);
        if (active) setImageUrl(objectUrl);
        else URL.revokeObjectURL(objectUrl);
      })
      .catch(() => {
        if (active) setImageUrl("");
      });

    return () => {
      active = false;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [photoPath]);

  return (
    <Avatar src={imageUrl || undefined} sx={{ width: size, height: size }}>
      <GroupOutlinedIcon />
    </Avatar>
  );
}

function TypingDots() {
  return (
    <span className="typing-dots" role="img" aria-label="Typing">
      <span />
      <span />
      <span />
    </span>
  );
}

function ColorModeButton({ colorMode, onToggleColorMode }) {
  const label = colorMode === "dark" ? "Switch to light mode" : "Switch to dark mode";

  return (
    <Tooltip title={label} placement="bottom">
      <Box
        component="span"
        sx={{
          display: "inline-flex",
          flex: "0 0 42px",
          width: 42,
          height: 42
        }}
      >
        <IconButton
          color="inherit"
          aria-label={label}
          onClick={onToggleColorMode}
          sx={{
            width: 42,
            height: 42,
            minWidth: 42,
            minHeight: 42,
            flex: "0 0 42px",
            p: 1,
            borderRadius: "50%"
          }}
        >
          {colorMode === "dark" ? <LightModeOutlinedIcon /> : <DarkModeOutlinedIcon />}
        </IconButton>
      </Box>
    </Tooltip>
  );
}

function visibleProfileFor(profile, blocks, viewerId) {
  if (!profile) return null;
  if (profile.is_deleted) {
    return {
      id: profile.id,
      username: profile.username,
      is_deleted: true,
      detailsHidden: false
    };
  }
  const ownerBlockedViewer = blocks.some((block) =>
    block.blocker_id === profile.id && block.blocked_id === viewerId
  );
  return ownerBlockedViewer
    ? { id: profile.id, username: profile.username, detailsHidden: true }
    : profile;
}

function messagePreview(message) {
  if (!message) return "";
  const parts = [];
  if (message.image_path) parts.push("Photo");
  if (message.body) parts.push(message.body);
  return parts.join(" · ");
}

function formatMessageTime(value) {
  const date = new Date(value);
  const now = new Date();
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();

  return sameDay
    ? date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })
    : date.toLocaleDateString([], { month: "short", day: "numeric" });
}

function AuthScreen({ colorMode, onToggleColorMode }) {
  const [mode, setMode] = useState("signin");
  const [displayName, setDisplayName] = useState("");
  const [username, setUsername] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [success, setSuccess] = useState("");

  const isSignUp = mode === "signup";

  async function handleSubmit(event) {
    event.preventDefault();
    setError("");
    setSuccess("");

    const cleanEmail = email.trim();
    const cleanUsername = username.trim().toLowerCase();
    const cleanDisplayName = displayName.trim();

    if (!cleanEmail || !password) {
      setError("Enter your email and password.");
      return;
    }

    if (isSignUp) {
      if (!/^[a-z0-9_]{3,24}$/.test(cleanUsername)) {
        setError("Usernames must be 3–24 characters and use only letters, numbers, or underscores.");
        return;
      }
      if (!cleanDisplayName || cleanDisplayName.length > 40) {
        setError("Enter a display name (up to 40 characters).");
        return;
      }
      if (password.length < 8) {
        setError("Use a password with at least 8 characters.");
        return;
      }
    }

    setBusy(true);
    try {
      if (isSignUp) {
        const { data: moderationResult, error: moderationError } = await supabase.functions.invoke(
          "moderate-signup",
          { body: { username: cleanUsername, display_name: cleanDisplayName } }
        );
        if (moderationError) {
          throw new Error(await readFunctionErrorMessage(
            moderationError,
            "Your sign-up details couldn't be checked. Please try again."
          ));
        }
        if (!moderationResult?.allowed) {
          throw new Error("Your sign-up details couldn't be approved by AI moderation.");
        }

        const confirmationRedirect = new URL(import.meta.env.BASE_URL, window.location.origin).toString();
        const { data, error: signUpError } = await supabase.auth.signUp({
          email: cleanEmail,
          password,
          options: {
            emailRedirectTo: confirmationRedirect,
            data: {
              username: cleanUsername,
              display_name: cleanDisplayName
            }
          }
        });
        if (signUpError) throw signUpError;

        if (data.session) {
          setSuccess("Your account is ready.");
        } else {
          setSuccess("Account created. Check your email to confirm it, then sign in.");
          setMode("signin");
          setPassword("");
        }
      } else {
        const { error: signInError } = await supabase.auth.signInWithPassword({
          email: cleanEmail,
          password
        });
        if (signInError) throw signInError;
      }
    } catch (submitError) {
      setError(submitError.message || "Something went wrong. Please try again.");
    } finally {
      setBusy(false);
    }
  }

  function changeMode(nextMode) {
    setMode(nextMode);
    setError("");
    setSuccess("");
  }

  return (
    <Box className="auth-screen">
      <Paper variant="outlined" className="auth-paper">
        <Box sx={{ display: "flex", justifyContent: "flex-end", mb: 0.5 }}>
          <ColorModeButton colorMode={colorMode} onToggleColorMode={onToggleColorMode} />
        </Box>
        <Stack spacing={2.5}>
          <Stack spacing={1} alignItems="center">
            <Avatar sx={{ width: 48, height: 48 }}>
              <ForumOutlinedIcon />
            </Avatar>
            <Typography variant="h5" component="h1">
              MUI Messages
            </Typography>
            <Typography color="text.secondary" textAlign="center">
              {isSignUp ? "Create an account to get started." : "Sign in to your account."}
            </Typography>
          </Stack>

          {error && <Alert severity="error">{error}</Alert>}
          {success && <Alert severity="success">{success}</Alert>}

          <Box component="form" onSubmit={handleSubmit}>
            <Stack spacing={2}>
              {isSignUp && (
                <>
                  <TextField
                    label="Display name"
                    value={displayName}
                    onChange={(event) => setDisplayName(event.target.value)}
                    autoComplete="name"
                    required
                    fullWidth
                    inputProps={{ maxLength: 40 }}
                  />
                  <TextField
                    label="Username"
                    value={username}
                    onChange={(event) => setUsername(event.target.value)}
                    autoComplete="username"
                    helperText="3–24 characters: letters, numbers, and underscores."
                    required
                    fullWidth
                    inputProps={{ maxLength: 24 }}
                  />
                </>
              )}
              <TextField
                label="Email"
                type="email"
                value={email}
                onChange={(event) => setEmail(event.target.value)}
                autoComplete="email"
                required
                fullWidth
              />
              <TextField
                label="Password"
                type="password"
                value={password}
                onChange={(event) => setPassword(event.target.value)}
                autoComplete={isSignUp ? "new-password" : "current-password"}
                required
                fullWidth
              />
              <Button type="submit" variant="contained" size="large" disabled={busy}>
                {busy ? "Please wait…" : isSignUp ? "Create account" : "Sign in"}
              </Button>
            </Stack>
          </Box>

          <Divider />
          <Typography textAlign="center" variant="body2" color="text.secondary">
            {isSignUp ? "Already have an account?" : "New here?"}{" "}
            <Button
              size="small"
              onClick={() => changeMode(isSignUp ? "signin" : "signup")}
              sx={{ minWidth: 0, verticalAlign: "baseline" }}
            >
              {isSignUp ? "Sign in" : "Create an account"}
            </Button>
          </Typography>
        </Stack>
      </Paper>
    </Box>
  );
}

function NewMessageDialog({ open, onClose, onStart }) {
  const [username, setUsername] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!open) {
      setUsername("");
      setError("");
      setBusy(false);
    }
  }, [open]);

  async function submit(event) {
    event.preventDefault();
    setError("");
    setBusy(true);
    try {
      await onStart(username);
    } catch (startError) {
      setError(startError.message || "Could not start the conversation.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open={open} onClose={onClose} fullWidth maxWidth="xs">
      <Box component="form" onSubmit={submit}>
        <DialogTitle>New message</DialogTitle>
        <DialogContent>
          <Stack spacing={2} sx={{ pt: 1 }}>
            <Typography variant="body2" color="text.secondary">
              Enter someone's username to start a private conversation.
            </Typography>
            {error && <Alert severity="error">{error}</Alert>}
            <TextField
              autoFocus
              label="Username"
              placeholder="username"
              value={username}
              onChange={(event) => setUsername(event.target.value)}
              fullWidth
              required
            />
          </Stack>
        </DialogContent>
        <DialogActions>
          <Button onClick={onClose} disabled={busy}>Cancel</Button>
          <Button type="submit" variant="contained" disabled={busy || !username.trim()}>
            {busy ? "Starting…" : "Start chat"}
          </Button>
        </DialogActions>
      </Box>
    </Dialog>
  );
}

function NewGroupDialog({ open, onClose, onCreate, currentUser, userBlocks }) {
  const [title, setTitle] = useState("");
  const [username, setUsername] = useState("");
  const [members, setMembers] = useState([]);
  const [busy, setBusy] = useState(false);
  const [adding, setAdding] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!open) {
      setTitle("");
      setUsername("");
      setMembers([]);
      setBusy(false);
      setAdding(false);
      setError("");
    }
  }, [open]);

  async function addMember() {
    const cleanUsername = username.trim().replace(/^@/, "").toLowerCase();
    if (!/^[a-z0-9_]{3,24}$/.test(cleanUsername)) {
      setError("Enter a valid username.");
      return;
    }
    if (members.some((member) => member.username === cleanUsername)) {
      setError("That person is already selected.");
      return;
    }
    if (members.length >= 49) {
      setError("Groups can have up to 50 members, including you.");
      return;
    }
    setAdding(true);
    setError("");
    try {
      const { data: target, error: targetError } = await supabase
        .from("profiles")
        .select("id, username, is_deleted")
        .eq("username", cleanUsername)
        .maybeSingle();
      if (targetError) throw targetError;
      if (!target || target.is_deleted) throw new Error("We couldn't find an active account with that username.");
      if (target.id === currentUser.id) throw new Error("You are added to the group automatically.");
      const blocked = userBlocks.some((item) =>
        (item.blocker_id === currentUser.id && item.blocked_id === target.id) ||
        (item.blocker_id === target.id && item.blocked_id === currentUser.id)
      );
      if (blocked) throw new Error("You can't add someone who has blocked you or whom you've blocked.");
      setMembers((current) => [...current, target]);
      setUsername("");
    } catch (addError) {
      setError(addError.message || "That person couldn't be added.");
    } finally {
      setAdding(false);
    }
  }

  async function submit(event) {
    event.preventDefault();
    const cleanTitle = title.trim();
    if (!cleanTitle || cleanTitle.length > 60) {
      setError("Group names must contain 1–60 characters.");
      return;
    }
    if (members.length < 2) {
      setError("Add at least two other people to create a group.");
      return;
    }
    setBusy(true);
    setError("");
    try {
      await onCreate(cleanTitle, members.map((member) => member.id));
    } catch (createError) {
      setError(createError.message || "The group couldn't be created.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open={open} onClose={busy ? undefined : onClose} fullWidth maxWidth="xs">
      <Box component="form" onSubmit={submit}>
        <DialogTitle>New group</DialogTitle>
        <DialogContent>
          <Stack spacing={2} sx={{ pt: 1 }}>
            <TextField label="Group name" value={title} onChange={(event) => setTitle(event.target.value)} inputProps={{ maxLength: 60 }} required fullWidth autoFocus />
            <Divider />
            <Typography variant="subtitle2">Add people</Typography>
            <Stack direction="row" spacing={1}>
              <TextField
                label="Username"
                placeholder="username"
                value={username}
                onChange={(event) => setUsername(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    event.preventDefault();
                    addMember();
                  }
                }}
                fullWidth
                size="small"
              />
              <Button onClick={addMember} disabled={adding || members.length >= 49 || !username.trim()} variant="outlined">
                {adding ? <CircularProgress size={20} /> : "Add"}
              </Button>
            </Stack>
            {members.length > 0 && (
              <Stack spacing={0.75}>
                <Typography variant="caption" color="text.secondary">{members.length} selected</Typography>
                {members.map((member) => (
                  <Stack key={member.id} direction="row" alignItems="center" justifyContent="space-between">
                    <Typography variant="body2">@{member.username}</Typography>
                    <Button size="small" color="inherit" onClick={() => setMembers((current) => current.filter((item) => item.id !== member.id))}>Remove</Button>
                  </Stack>
                ))}
              </Stack>
            )}
            {error && <Alert severity="error">{error}</Alert>}
          </Stack>
        </DialogContent>
        <DialogActions>
          <Button onClick={onClose} disabled={busy}>Cancel</Button>
          <Button type="submit" variant="contained" disabled={busy || members.length < 2 || !title.trim()}>
            {busy ? "Creating…" : "Create group"}
          </Button>
        </DialogActions>
      </Box>
    </Dialog>
  );
}

function ProfileDialog({ open, profile: profileToShow, editable, onClose, onSaved }) {
  const [editing, setEditing] = useState(false);
  const [displayName, setDisplayName] = useState("");
  const [bio, setBio] = useState("");
  const [avatarFile, setAvatarFile] = useState(null);
  const [removeAvatar, setRemoveAvatar] = useState(false);
  const [previewUrl, setPreviewUrl] = useState("");
  const [busy, setBusy] = useState(false);
  const [avatarPreparing, setAvatarPreparing] = useState(false);
  const [error, setError] = useState("");
  const storedAvatarUrl = useAvatarUrl(profileToShow?.avatar_path);

  useEffect(() => {
    if (!open || !profileToShow) return;
    setEditing(false);
    setBusy(false);
    setDisplayName(profileToShow.display_name || "");
    setBio(profileToShow.bio || "");
    setAvatarFile(null);
    setRemoveAvatar(false);
    setError("");
  }, [open, profileToShow?.id]);

  useEffect(() => {
    if (!avatarFile) {
      setPreviewUrl("");
      return undefined;
    }
    const objectUrl = URL.createObjectURL(avatarFile);
    setPreviewUrl(objectUrl);
    return () => URL.revokeObjectURL(objectUrl);
  }, [avatarFile]);

  if (!profileToShow) return null;

  const shownAvatar = previewUrl || (
    removeAvatar ? undefined : storedAvatarUrl || undefined
  );

  async function choosePhoto(event) {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;

    if (!["image/jpeg", "image/png", "image/webp"].includes(file.type)) {
      setError("Choose a JPG, PNG, or WebP image. Animated images are not accepted.");
      return;
    }
    if (file.size <= 0 || file.size > 5 * 1024 * 1024) {
      setError("Profile photos must be 5 MB or smaller.");
      return;
    }

    setError("");
    setAvatarPreparing(true);
    try {
      const normalizedPhoto = await prepareMessagePhoto(file);
      if (normalizedPhoto.size > 5 * 1024 * 1024) {
        throw new Error("The processed profile photo must be 5 MB or smaller.");
      }
      setAvatarFile(normalizedPhoto);
      setRemoveAvatar(false);
    } catch (photoError) {
      setError(photoError.message || "This profile photo couldn't be processed.");
    } finally {
      setAvatarPreparing(false);
    }
  }

  function cancelEditing() {
    setEditing(false);
    setDisplayName(profileToShow.display_name || "");
    setBio(profileToShow.bio || "");
    setAvatarFile(null);
    setRemoveAvatar(false);
    setError("");
  }

  async function saveProfile() {
    const cleanDisplayName = displayName.trim();
    const cleanBio = bio.trim();

    if (!cleanDisplayName || cleanDisplayName.length > 40) {
      setError("Enter a display name up to 40 characters long.");
      return;
    }
    if (cleanBio.length > 280) {
      setError("Your bio must be 280 characters or fewer.");
      return;
    }
    if (busy || avatarPreparing) return;

    setBusy(true);
    setError("");

    try {
      const formData = new FormData();
      formData.set("action", "update-profile");
      formData.set("display_name", cleanDisplayName);
      formData.set("bio", cleanBio);
      formData.set("remove_avatar", String(removeAvatar));
      if (avatarFile) formData.set("avatar", avatarFile, "avatar.jpg");

      const { data, error: updateError } = await supabase.functions.invoke(
        "moderate-content",
        { body: formData }
      );
      if (updateError) {
        throw new Error(await readFunctionErrorMessage(updateError, "Your profile couldn't be saved."));
      }
      if (!data?.profile) throw new Error("The profile update did not return a saved profile.");

      onSaved({ ...profileToShow, ...data.profile });
      if (data.avatarCleanupWarning) {
        console.warn("The previous profile photo could not be removed from storage.");
      }
      onClose();
    } catch (saveError) {
      setError(saveError.message || "Your profile couldn't be saved.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog
      open={open}
      onClose={() => {
        if (!busy) onClose();
      }}
      fullWidth
      maxWidth="xs"
    >
      <Box>
        <DialogTitle>Profile</DialogTitle>
        <DialogContent>
          <Stack spacing={2.5} alignItems="center" sx={{ pt: 1 }}>
            <Avatar
              src={shownAvatar}
              alt={profileToShow.display_name || profileToShow.username}
              sx={{ width: 104, height: 104, fontSize: 32 }}
            >
              {initials(profileToShow.display_name || profileToShow.username)}
            </Avatar>

            {editing ? (
              <Stack direction="row" spacing={1} justifyContent="center">
                <Button component="label" type="button" variant="outlined" size="small" disabled={avatarPreparing || busy}>
                  Choose photo
                  <input
                    hidden
                    type="file"
                    accept="image/jpeg,image/png,image/webp"
                    onChange={choosePhoto}
                  />
                </Button>
                {(profileToShow.avatar_path || avatarFile) && !removeAvatar && (
                  <Button
                    type="button"
                    color="error"
                    size="small"
                    onClick={() => {
                      setAvatarFile(null);
                      setRemoveAvatar(true);
                    }}
                  >
                    Remove
                  </Button>
                )}
              </Stack>
            ) : (
              <Stack spacing={0.25} alignItems="center">
                {!profileToShow.detailsHidden && (
                  <Typography variant="h6" textAlign="center">
                    {profileToShow.display_name || profileToShow.username}
                  </Typography>
                )}
                <Typography variant="body2" color="text.secondary">
                  @{profileToShow.username}
                </Typography>
              </Stack>
            )}

            {editing ? (
              <Stack spacing={2} sx={{ width: "100%" }}>
                <TextField
                  label="Display name"
                  value={displayName}
                  onChange={(event) => setDisplayName(event.target.value)}
                  inputProps={{ maxLength: 40 }}
                  fullWidth
                  required
                />
                <TextField
                  label="Bio"
                  value={bio}
                  onChange={(event) => setBio(event.target.value)}
                  inputProps={{ maxLength: 280 }}
                  helperText={bio.length + "/280"}
                  multiline
                  minRows={3}
                  maxRows={5}
                  fullWidth
                />
                <Typography variant="caption" color="text.secondary">
                  Your display name, bio, and profile photo are checked by automatic content moderation before saving.
                </Typography>
                <Box>
                  <Typography variant="body2" color="text.secondary">
                    Username
                  </Typography>
                  <Typography variant="body1">@{profileToShow.username}</Typography>
                  <Typography variant="caption" color="text.secondary">
                    Usernames can't be changed.
                  </Typography>
                </Box>
              </Stack>
            ) : (
              <Box sx={{ width: "100%" }}>
                {profileToShow.is_deleted ? (
                  <Typography variant="body2" color="text.secondary" textAlign="center">
                    This account was deleted. The existing conversation and its messages remain available.
                  </Typography>
                ) : profileToShow.detailsHidden ? (
                  <Typography variant="body2" color="text.secondary" textAlign="center">
                    Only this username is visible because this person has blocked you.
                  </Typography>
                ) : profileToShow.bio ? (
                  <Typography variant="body2" sx={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>
                    {profileToShow.bio}
                  </Typography>
                ) : (
                  <Typography variant="body2" color="text.secondary" textAlign="center">
                    No bio yet.
                  </Typography>
                )}
              </Box>
            )}

            {error && <Alert severity="error" sx={{ width: "100%" }}>{error}</Alert>}
          </Stack>
        </DialogContent>
        <DialogActions>
          {editing ? (
            <>
              <Button type="button" onClick={cancelEditing} disabled={busy || avatarPreparing}>Cancel</Button>
              <Button
                type="button"
                variant="contained"
                onClick={saveProfile}
                disabled={busy || avatarPreparing || !displayName.trim()}
              >
                {busy ? "Saving…" : "Save"}
              </Button>
            </>
          ) : editable ? (
            <>
              <Button
                type="button"
                variant="contained"
                onClick={(event) => {
                  event.preventDefault();
                  event.stopPropagation();
                  setEditing(true);
                }}
              >
                Edit profile
              </Button>
            </>
          ) : (
            <Button type="button" onClick={onClose}>Close</Button>
          )}
        </DialogActions>
      </Box>
    </Dialog>
  );
}

function DeleteAccountDialog({ open, username, busy, error, onClose, onConfirm }) {
  const [confirmation, setConfirmation] = useState("");

  useEffect(() => {
    if (open) setConfirmation("");
  }, [open]);

  return (
    <Dialog
      open={open}
      onClose={() => {
        if (!busy) onClose();
      }}
      fullWidth
      maxWidth="xs"
    >
      <Box
        component="form"
        onSubmit={(event) => {
          event.preventDefault();
          onConfirm(confirmation);
        }}
      >
        <DialogTitle>Delete your account?</DialogTitle>
        <DialogContent>
          <Stack spacing={2} sx={{ pt: 1 }}>
            <Alert severity="warning">
              This action is permanent and cannot be undone.
            </Alert>
            <Typography variant="body2" color="text.secondary">
              Your login and email, display name, bio, profile photo, blocks, and read receipts will be deleted.
              Your username will remain reserved, and your existing conversations and messages will remain
              available to the other participants. You will not be able to sign in again or send new messages
              from this account.
            </Typography>
            <TextField
              autoFocus
              fullWidth
              label="Type your username to confirm"
              value={confirmation}
              onChange={(event) => setConfirmation(event.target.value)}
              helperText={username ? "Enter " + username + " exactly." : "Enter your username exactly."}
              autoComplete="off"
              disabled={busy}
            />
            {error && <Alert severity="error">{error}</Alert>}
          </Stack>
        </DialogContent>
        <DialogActions>
          <Button type="button" onClick={onClose} disabled={busy}>Cancel</Button>
          <Button
            type="submit"
            color="error"
            variant="contained"
            disabled={busy || confirmation !== username}
          >
            {busy ? "Deleting…" : "Delete account"}
          </Button>
        </DialogActions>
      </Box>
    </Dialog>
  );
}


function Messages({ profile, onSignOut, onProfileUpdate, colorMode, onToggleColorMode }) {
  const [conversations, setConversations] = useState([]);
  const [lastMessages, setLastMessages] = useState({});
  const [selectedId, setSelectedId] = useState(null);
  const [messages, setMessages] = useState([]);
  const [draft, setDraft] = useState("");
  const [selectedPhoto, setSelectedPhoto] = useState(null);
  const [photoPreparing, setPhotoPreparing] = useState(false);
  const [photoError, setPhotoError] = useState("");
  const [photoToView, setPhotoToView] = useState("");
  const photoInputRef = useRef(null);
  const [loadingConversations, setLoadingConversations] = useState(true);
  const [loadingMessages, setLoadingMessages] = useState(false);
  const [sending, setSending] = useState(false);
  const [newMessageOpen, setNewMessageOpen] = useState(false);
  const [newGroupOpen, setNewGroupOpen] = useState(false);
  const [groupInfoOpen, setGroupInfoOpen] = useState(false);
  const [groupActionBusy, setGroupActionBusy] = useState(false);
  const [groupPhotoBusy, setGroupPhotoBusy] = useState(false);
  const [groupDialogError, setGroupDialogError] = useState("");
  const [groupDialogWarning, setGroupDialogWarning] = useState("");
  const groupPhotoInputRef = useRef(null);
  const [groupUsername, setGroupUsername] = useState("");
  const [groupTitleDraft, setGroupTitleDraft] = useState("");
  const [typingUserIds, setTypingUserIds] = useState([]);
  const [pageError, setPageError] = useState("");
  const [pageWarning, setPageWarning] = useState("");
  const [peerTyping, setPeerTyping] = useState(false);
  const [localTypingActive, setLocalTypingActive] = useState(false);
  const [typingReady, setTypingReady] = useState(false);
  const [onlineUsers, setOnlineUsers] = useState({});

  useEffect(() => {
    let active = true;

    const retryPhotoCleanup = async () => {
      try {
        const { data, error } = await supabase.functions.invoke("delete-message", {
          body: { action: "retry-cleanup" }
        });
        if (!active) return;
        if (error) {
          console.warn("Could not retry message photo cleanup:", error.message);
          return;
        }

        const pending = Number(data?.pending || 0);
        setPageWarning(
          pending > 0
            ? `Photo cleanup is still pending for ${pending} file(s). It will keep retrying while you're signed in.`
            : ""
        );
      } catch (retryError) {
        if (active) {
          console.warn(
            "Could not retry message photo cleanup:",
            retryError?.message || retryError
          );
        }
      }
    };

    void retryPhotoCleanup();
    const retryTimer = window.setInterval(retryPhotoCleanup, 60_000);

    return () => {
      active = false;
      window.clearInterval(retryTimer);
    };
  }, [profile?.id]);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [showOwnTypingIndicator, setShowOwnTypingIndicator] = useState(() => {
    try {
      return window.localStorage.getItem("mui-messages-show-own-typing") === "true";
    } catch {
      return false;
    }
  });
  const [hideOnlineStatus, setHideOnlineStatus] = useState(true);
  const [settingsLoaded, setSettingsLoaded] = useState(false);
  const [settingsSaving, setSettingsSaving] = useState(false);
  const [settingsError, setSettingsError] = useState("");
  const [conversationReads, setConversationReads] = useState({});
  const [messageMenuAnchor, setMessageMenuAnchor] = useState(null);
  const [messageActionTarget, setMessageActionTarget] = useState(null);
  const [editingMessage, setEditingMessage] = useState(null);
  const [editBody, setEditBody] = useState("");
  const [editBusy, setEditBusy] = useState(false);
  const [messageToDelete, setMessageToDelete] = useState(null);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [userBlocks, setUserBlocks] = useState([]);
  const [loadingBlocks, setLoadingBlocks] = useState(true);
  const [blockMenuAnchor, setBlockMenuAnchor] = useState(null);
  const [blockDialogTarget, setBlockDialogTarget] = useState(null);
  const [blockBusy, setBlockBusy] = useState(false);
  const [moderationDialogOpen, setModerationDialogOpen] = useState(false);
  const [moderationBusy, setModerationBusy] = useState(false);
  const [moderationError, setModerationError] = useState("");
  const [moderationSuccess, setModerationSuccess] = useState("");
  const [acceptedGroupConsentKey, setAcceptedGroupConsentKey] = useState("");
  const [profileDialogProfile, setProfileDialogProfile] = useState(null);
  const [deleteAccountOpen, setDeleteAccountOpen] = useState(false);
  const [deleteAccountBusy, setDeleteAccountBusy] = useState(false);
  const [deleteAccountError, setDeleteAccountError] = useState("");
  const endOfMessagesRef = useRef(null);
  const typingChannelRef = useRef(null);
  const typingStopTimerRef = useRef(null);
  const typingHeartbeatTimerRef = useRef(null);
  const peerTypingTimerRef = useRef(null);
  const typingTimersRef = useRef(new Map());
  const selectedOfflineTimersRef = useRef(new Map());
  const selectedDisconnectTimerRef = useRef(null);
  const typingActiveRef = useRef(false);
  const typingReadyRef = useRef(false);
  const typingBroadcastStateRef = useRef(false);
  const draftRef = useRef(draft);
  const selectedIdRef = useRef(selectedId);
  const messagesRef = useRef(messages);
  selectedIdRef.current = selectedId;
  messagesRef.current = messages;
  draftRef.current = draft;
  typingReadyRef.current = typingReady;

  useEffect(() => {
    const previewUrl = selectedPhoto?.previewUrl;
    return () => {
      if (previewUrl) URL.revokeObjectURL(previewUrl);
    };
  }, [selectedPhoto?.previewUrl]);

  useEffect(() => {
    let active = true;
    setSettingsLoaded(false);
    setSettingsError("");

    async function loadSettings() {
      const { data, error } = await supabase
        .from("user_settings")
        .select("hide_online_status")
        .eq("user_id", profile.id)
        .maybeSingle();

      if (error) throw error;

      let settings = data;
      if (!settings) {
        const { data: created, error: createError } = await supabase
          .from("user_settings")
          .upsert({ user_id: profile.id }, { onConflict: "user_id" })
          .select("hide_online_status")
          .single();
        if (createError) throw createError;
        settings = created;
      }

      if (!active) return;
      setHideOnlineStatus(Boolean(settings.hide_online_status));
      setSettingsLoaded(true);
    }

    loadSettings().catch((error) => {
      if (!active) return;
      // Fail closed: do not publish Presence if the privacy preference cannot be read.
      setHideOnlineStatus(true);
      setSettingsError(error.message || "Your privacy settings could not be loaded.");
      setSettingsLoaded(true);
    });

    return () => {
      active = false;
    };
  }, [profile.id]);

  useEffect(() => {
    const channel = supabase
      .channel("user-settings-" + profile.id)
      .on(
        "postgres_changes",
        {
          event: "*",
          schema: "public",
          table: "user_settings",
          filter: "user_id=eq." + profile.id
        },
        (payload) => {
          if (typeof payload.new?.hide_online_status === "boolean") {
            setHideOnlineStatus(payload.new.hide_online_status);
          }
        }
      )
      .subscribe();

    return () => {
      supabase.removeChannel(channel);
    };
  }, [profile.id]);

  const selectedConversation = conversations.find((item) => item.id === selectedId) || null;
  const isGroupConversation = selectedConversation?.conversation_type === "group";
  const selectedGroupMembers = selectedConversation?.members || [];
  const myGroupMembership = selectedGroupMembers.find((member) => member.user_id === profile.id);
  const canManageGroup = Boolean(myGroupMembership && ["owner", "admin"].includes(myGroupMembership.role));
  const selectedPeer = visibleProfileFor(selectedConversation?.peer, userBlocks, profile.id);
  const profileForDialog = visibleProfileFor(profileDialogProfile, userBlocks, profile.id);
  const ownMessageAvatarUrl = useAvatarUrl(profile.avatar_path);
  const peerMessageAvatarUrl = useAvatarUrl(selectedPeer?.avatar_path);
  const selectedPeerId = selectedConversation?.peer?.id || null;
  const blockedByMe = Boolean(selectedPeerId && userBlocks.some((block) =>
    block.blocker_id === profile.id && block.blocked_id === selectedPeerId
  ));
  const blockedByPeer = Boolean(selectedPeerId && userBlocks.some((block) =>
    block.blocker_id === selectedPeerId && block.blocked_id === profile.id
  ));
  const conversationBlocked = !isGroupConversation && (blockedByMe || blockedByPeer);
  const peerAccountDeleted = !isGroupConversation && Boolean(selectedPeer?.is_deleted);
  const conversationUnavailable = isGroupConversation ? !myGroupMembership : conversationBlocked || peerAccountDeleted;
  useEffect(() => {
    setGroupTitleDraft(selectedConversation?.title || "");
    setGroupDialogError("");
    setGroupDialogWarning("");
    setGroupUsername("");
  }, [selectedId, selectedConversation?.title]);

  useEffect(() => {
    if (!selectedConversation?.unrestricted_requested_by) setAcceptedGroupConsentKey("");
  }, [selectedConversation?.id, selectedConversation?.unrestricted_requested_by]);
  const presenceConversationKey = useMemo(() => {
    if (loadingBlocks) return "";

    const blockedPeerIds = new Set(
      userBlocks.flatMap((block) => (
        block.blocker_id === profile.id
          ? [block.blocked_id]
          : block.blocked_id === profile.id
            ? [block.blocker_id]
            : []
      ))
    );

    return conversations
      .filter((conversation) => conversation.id && conversation.id !== selectedId)
      .map((conversation) => {
        const peerIds = (conversation.members || [])
          .filter((member) => member.user_id !== profile.id && !member.is_deleted && !blockedPeerIds.has(member.user_id))
          .map((member) => member.user_id)
          .sort();
        return peerIds.length ? conversation.id + ":" + peerIds.join(",") : null;
      })
      .filter(Boolean)
      .sort()
      .join("|");
  }, [conversations, userBlocks, profile.id, loadingBlocks, selectedId]);

  const sendTypingBroadcast = useCallback((isTyping, force = false) => {
    const channel = typingChannelRef.current;
    if (!channel || !typingReadyRef.current) return;
    if (!force && typingBroadcastStateRef.current === isTyping) return;

    typingBroadcastStateRef.current = isTyping;
    Promise.resolve(channel.send({
      type: "broadcast",
      event: "typing",
      payload: {
        user_id: profile.id,
        typing: isTyping,
        sent_at: Date.now()
      }
    })).then((status) => {
      if (status === "error" && typingBroadcastStateRef.current === isTyping) {
        typingBroadcastStateRef.current = null;
      }
    }).catch(() => {
      if (typingBroadcastStateRef.current === isTyping) {
        typingBroadcastStateRef.current = null;
      }
    });
  }, [profile.id]);

  const stopLocalTyping = useCallback(() => {
    if (typingStopTimerRef.current) {
      clearTimeout(typingStopTimerRef.current);
      typingStopTimerRef.current = null;
    }
    if (typingHeartbeatTimerRef.current) {
      clearTimeout(typingHeartbeatTimerRef.current);
      typingHeartbeatTimerRef.current = null;
    }
    typingActiveRef.current = false;
    setLocalTypingActive(false);
    sendTypingBroadcast(false);
  }, [sendTypingBroadcast]);

  const handleDraftChange = useCallback((nextDraft) => {
    draftRef.current = nextDraft;
    setDraft(nextDraft);

    if (!nextDraft.trim()) {
      stopLocalTyping();
      return;
    }

    setLocalTypingActive(true);
    if (!typingActiveRef.current) {
      typingActiveRef.current = true;
      sendTypingBroadcast(true);

      const scheduleHeartbeat = () => {
        typingHeartbeatTimerRef.current = setTimeout(() => {
          if (!typingActiveRef.current) return;
          sendTypingBroadcast(true, true);
          scheduleHeartbeat();
        }, 2500);
      };
      scheduleHeartbeat();
    }

    if (typingStopTimerRef.current) clearTimeout(typingStopTimerRef.current);
    typingStopTimerRef.current = setTimeout(() => {
      stopLocalTyping();
    }, 750);
  }, [sendTypingBroadcast, stopLocalTyping]);

  const fetchConversationReads = useCallback(async (conversationId) => {
    const { data, error } = await supabase
      .from("conversation_reads")
      .select("user_id, last_read_at")
      .eq("conversation_id", conversationId);

    if (error) throw error;

    const readMap = {};
    for (const read of data || []) {
      readMap[read.user_id] = read;
    }
    return readMap;
  }, []);

  const markConversationRead = useCallback(async (conversationId) => {
    if (document.visibilityState !== "visible") return;

    const { data, error } = await supabase.rpc("mark_conversation_read", {
      p_conversation_id: conversationId
    });

    if (error) throw error;
    if (data && selectedIdRef.current === conversationId) {
      setConversationReads((current) => ({
        ...current,
        [profile.id]: { user_id: profile.id, last_read_at: data }
      }));
    }
  }, [profile.id]);

  const refreshConversations = useCallback(async () => {
    setPageError("");
    const { data: ownMemberships, error: ownMembershipError } = await supabase
      .from("conversation_members")
      .select("conversation_id")
      .eq("user_id", profile.id)
      .is("left_at", null);
    if (ownMembershipError) throw ownMembershipError;

    const conversationIds = [...new Set((ownMemberships || []).map((item) => item.conversation_id))];
    if (conversationIds.length === 0) {
      setConversations([]);
      setLastMessages({});
      if (selectedIdRef.current) setSelectedId(null);
      setLoadingConversations(false);
      return;
    }

    const { data: rows, error: conversationError } = await supabase
      .from("conversations")
      .select("id, user_a, user_b, conversation_type, title, created_by, created_at, moderation_mode, unrestricted_requested_by, unrestricted_requested_at, photo_path")
      .in("id", conversationIds)
      .order("created_at", { ascending: false });
    if (conversationError) throw conversationError;
    if (!rows || rows.length === 0) {
      setConversations([]);
      setLastMessages({});
      if (selectedIdRef.current) setSelectedId(null);
      setLoadingConversations(false);
      return;
    }

    const ids = rows.map((row) => row.id);
    const [membersResult, messageResult] = await Promise.all([
      supabase.from("conversation_members")
        .select("conversation_id, user_id, role, joined_at")
        .in("conversation_id", ids)
        .is("left_at", null)
        .order("joined_at", { ascending: true }),
      supabase.from("messages")
        .select("id, conversation_id, sender_id, body, image_path, image_content_type, created_at, edited_at")
        .in("conversation_id", ids)
        .order("created_at", { ascending: false })
        .limit(1000)
    ]);
    if (membersResult.error) throw membersResult.error;
    if (messageResult.error) throw messageResult.error;

    const memberRows = membersResult.data || [];
    const otherIds = [...new Set(memberRows.map((item) => item.user_id).filter((id) => id !== profile.id))];
    const [profileResult, detailsResult] = otherIds.length
      ? await Promise.all([
          supabase.from("profiles").select("id, username, is_deleted").in("id", otherIds),
          supabase.from("profile_details").select("id, display_name, bio, avatar_path").in("id", otherIds)
        ])
      : [{ data: [], error: null }, { data: [], error: null }];
    if (profileResult.error) throw profileResult.error;
    if (detailsResult.error) throw detailsResult.error;

    const profileById = new Map((profileResult.data || []).map((item) => [item.id, item]));
    const detailsById = new Map((detailsResult.data || []).map((item) => [item.id, item]));
    const membersByConversation = {};
    for (const membership of memberRows) {
      const identity = membership.user_id === profile.id ? profile : profileById.get(membership.user_id);
      if (!identity) continue;
      const details = membership.user_id === profile.id ? profile : detailsById.get(membership.user_id);
      const member = {
        ...identity,
        ...(identity.is_deleted ? {} : (details || {})),
        id: membership.user_id,
        user_id: membership.user_id,
        role: membership.role,
        joined_at: membership.joined_at,
        detailsHidden: !identity.is_deleted && membership.user_id !== profile.id && !details
      };
      if (!membersByConversation[membership.conversation_id]) membersByConversation[membership.conversation_id] = [];
      membersByConversation[membership.conversation_id].push(member);
    }

    const latestByConversation = {};
    for (const message of messageResult.data || []) {
      if (!latestByConversation[message.conversation_id]) latestByConversation[message.conversation_id] = message;
    }

    const nextConversations = rows.map((row) => {
      const members = membersByConversation[row.id] || [];
      const peer = row.conversation_type === "direct"
        ? members.find((member) => member.user_id !== profile.id) || null
        : null;
      return { ...row, members, peer };
    });
    setConversations(nextConversations);
    if (selectedIdRef.current && !nextConversations.some((item) => item.id === selectedIdRef.current)) {
      setSelectedId(null);
    }
    setLastMessages(latestByConversation);
    setLoadingConversations(false);
  }, [profile.id]);

  useEffect(() => {
    const hiddenOwnerIds = new Set(
      userBlocks
        .filter((block) => block.blocked_id === profile.id)
        .map((block) => block.blocker_id)
    );
    if (hiddenOwnerIds.size === 0) return;

    const hideProfile = (candidate) => (
      candidate && hiddenOwnerIds.has(candidate.id)
        ? { id: candidate.id, username: candidate.username, detailsHidden: true }
        : candidate
    );

    setConversations((current) => current.map((conversation) => {
      const peer = hideProfile(conversation.peer);
      return peer === conversation.peer ? conversation : { ...conversation, peer };
    }));
    setProfileDialogProfile((current) => hideProfile(current));
  }, [userBlocks, profile.id]);

  useEffect(() => {
    let active = true;
    setLoadingBlocks(true);
    supabase
      .from("user_blocks")
      .select("blocker_id, blocked_id, created_at")
      .or("blocker_id.eq." + profile.id + ",blocked_id.eq." + profile.id)
      .then(({ data, error }) => {
        if (!active) return;
        if (error) {
          setPageError(error.message || "Could not load your blocked users.");
        } else {
          setUserBlocks(data || []);
        }
        setLoadingBlocks(false);
      });

    return () => {
      active = false;
    };
  }, [profile.id]);

  useEffect(() => {
    try {
      window.localStorage.setItem("mui-messages-show-own-typing", String(showOwnTypingIndicator));
    } catch {
      // The setting still applies for this session when storage is unavailable.
    }
  }, [showOwnTypingIndicator]);

  useEffect(() => {
    let active = true;
    setLoadingConversations(true);
    refreshConversations().catch((error) => {
      if (active) {
        setPageError(error.message || "Could not load your conversations.");
        setLoadingConversations(false);
      }
    });
    return () => {
      active = false;
    };
  }, [refreshConversations]);

  useEffect(() => {
    let active = true;
    const applyModerationUpdate = (payload) => {
      if (!active || !payload?.new?.id) return;
      const updated = payload.new;
      setConversations((current) => current.map((item) => (
        item.id === updated.id ? { ...item, ...updated } : item
      )));
    };

    const channel = supabase
      .channel("conversation-moderation-updates:" + profile.id)
      .on(
        "postgres_changes",
        {
          event: "UPDATE",
          schema: "public",
          table: "conversations"
        },
        applyModerationUpdate
      )
      .subscribe();

    return () => {
      active = false;
      supabase.removeChannel(channel);
    };
  }, [profile.id]);

  // Keep a lightweight Presence connection for each conversation. The selected
  // chat has its own combined Presence + Broadcast channel below.
  useEffect(() => {
    let active = true;
    const channels = [];
    const offlineTimers = new Map();
    const disconnectTimers = new Map();
    if (!settingsLoaded) {
      return () => {
        active = false;
      };
    }
    const conversationsToWatch = presenceConversationKey
      ? presenceConversationKey.split("|").map((entry) => {
          const separator = entry.indexOf(":");
          return {
            conversationId: entry.slice(0, separator),
            peerIds: entry.slice(separator + 1).split(",").filter(Boolean)
          };
        })
      : [];

    const clearTimer = (map, peerId) => {
      const timer = map.get(peerId);
      if (timer) clearTimeout(timer);
      map.delete(peerId);
    };

    const updatePresence = (channel, peerIds, channelHealthy) => {
      if (!active || !channelHealthy) return;
      const entries = Object.values(channel.presenceState()).flat();
      const onlineIds = new Set(entries.filter((entry) => entry.online === true).map((entry) => entry.user_id));

      for (const peerId of peerIds) {
        if (onlineIds.has(peerId)) {
          clearTimer(offlineTimers, peerId);
          clearTimer(disconnectTimers, peerId);
          setOnlineUsers((current) => current[peerId] === true ? current : { ...current, [peerId]: true });
        } else {
          clearTimer(offlineTimers, peerId);
          const timer = setTimeout(() => {
            offlineTimers.delete(peerId);
            if (!active) return;
            setOnlineUsers((current) => current[peerId] === false ? current : { ...current, [peerId]: false });
          }, 1400);
          offlineTimers.set(peerId, timer);
        }
      }
    };

    conversationsToWatch.forEach(({ conversationId, peerIds }) => {
      const channel = supabase.channel("conversation:" + conversationId, {
        config: {
          private: true,
          presence: { key: profile.id }
        }
      });
      let channelHealthy = false;

      const sync = () => updatePresence(channel, peerIds, channelHealthy);

      channel
        .on("presence", { event: "sync" }, sync)
        .on("presence", { event: "join" }, sync)
        .on("presence", { event: "leave" }, sync)
        .subscribe(async (status) => {
          if (!active) return;
          if (status === "SUBSCRIBED") {
            channelHealthy = true;
            peerIds.forEach((peerId) => clearTimer(disconnectTimers, peerId));
            try {
              if (!hideOnlineStatus) {
                const trackStatus = await channel.track({
                  user_id: profile.id,
                  online: true
                });
                if (trackStatus === "error") throw new Error("Presence tracking was rejected.");
              }
              sync();
            } catch {
              channelHealthy = false;
              setOnlineUsers((current) => {
                const next = { ...current };
                peerIds.forEach((peerId) => { next[peerId] = false; });
                return next;
              });
            }
          } else if (status === "CHANNEL_ERROR" || status === "TIMED_OUT" || status === "CLOSED") {
            channelHealthy = false;
            peerIds.forEach((peerId) => {
              clearTimer(disconnectTimers, peerId);
              const timer = setTimeout(() => {
                disconnectTimers.delete(peerId);
                if (!active || channelHealthy) return;
                setOnlineUsers((current) => ({ ...current, [peerId]: false }));
              }, 12000);
              disconnectTimers.set(peerId, timer);
            });
          }
        });

      channels.push(channel);
    });

    return () => {
      active = false;
      channels.forEach((channel) => supabase.removeChannel(channel));
      offlineTimers.forEach((timer) => clearTimeout(timer));
      disconnectTimers.forEach((timer) => clearTimeout(timer));
      offlineTimers.clear();
      disconnectTimers.clear();
    };
  }, [profile.id, presenceConversationKey, hideOnlineStatus, settingsLoaded]);

  useEffect(() => {
    let active = true;
    if (!selectedId) {
      setMessages([]);
      setConversationReads({});
      setSelectedPhoto(null);
      setPhotoError("");
      setPeerTyping(false);
      setLoadingMessages(false);
      return () => {
        active = false;
      };
    }

    setMessages([]);
    setConversationReads({});
    setDraft("");
    setSelectedPhoto(null);
    setPhotoError("");
    setLoadingMessages(true);

    Promise.all([
      supabase
        .from("messages")
        .select("id, conversation_id, sender_id, body, image_path, image_content_type, created_at, edited_at")
        .eq("conversation_id", selectedId)
        .order("created_at", { ascending: false })
        .limit(500),
      fetchConversationReads(selectedId)
        .then((data) => ({ data }))
        .catch((error) => ({ error }))
    ]).then(([messageResult, readsResult]) => {
      if (!active) return;
      if (messageResult.error) {
        setPageError(messageResult.error.message);
        setLoadingMessages(false);
        return;
      }

      const loadedMessages = (messageResult.data || []).reverse();
      setMessages(loadedMessages);
      if (readsResult.error) {
        setPageError(readsResult.error.message || "Could not load read receipts.");
      } else {
        setConversationReads(readsResult.data);
      }
      setLoadingMessages(false);

      if (loadedMessages.length > 0 && document.visibilityState === "visible") {
        markConversationRead(selectedId).catch((error) => {
          if (active) setPageError(error.message || "Could not update the read receipt.");
        });
      }
    }).catch((error) => {
      if (!active) return;
      setPageError(error.message || "Could not load messages.");
      setLoadingMessages(false);
    });

    return () => {
      active = false;
    };
  }, [selectedId, fetchConversationReads, markConversationRead]);

  useEffect(() => {
    const channel = supabase
      .channel("messages-for-" + profile.id)
      .on(
        "postgres_changes",
        { event: "*", schema: "public", table: "messages" },
        (payload) => {
          if (payload.eventType === "INSERT") {
            const incoming = payload.new;
            setLastMessages((current) => ({
              ...current,
              [incoming.conversation_id]: incoming
            }));

            if (incoming.conversation_id === selectedId) {
              setMessages((current) =>
                current.some((item) => item.id === incoming.id)
                  ? current
                  : [...current, incoming]
              );
              if (incoming.sender_id !== profile.id && document.visibilityState === "visible") {
                markConversationRead(incoming.conversation_id).catch((error) => {
                  setPageError(error.message || "Could not update the read receipt.");
                });
              }
            } else {
              refreshConversations().catch((error) => setPageError(error.message));
            }
            return;
          }

          if (payload.eventType === "UPDATE") {
            const updated = payload.new;
            setMessages((current) =>
              current.map((item) => item.id === updated.id ? updated : item)
            );
            setLastMessages((current) => (
              current[updated.conversation_id]?.id === updated.id
                ? { ...current, [updated.conversation_id]: updated }
                : current
            ));
            return;
          }

          if (payload.eventType === "DELETE") {
            const deletedId = payload.old?.id;
            if (deletedId) {
              setMessages((current) => current.filter((item) => item.id !== deletedId));
            }
            refreshConversations().catch((error) => setPageError(error.message));
          }
        }
      )
      .on(
        "postgres_changes",
        { event: "*", schema: "public", table: "conversation_members" },
        () => {
          refreshConversations().catch((refreshError) => {
            setPageError(refreshError.message || "Could not refresh group members.");
          });
        }
      )
      .on(
        "postgres_changes",
        { event: "*", schema: "public", table: "user_blocks" },
        (payload) => {
          const changed = payload.eventType === "DELETE" ? payload.old : payload.new;
          if (
            !changed?.blocker_id ||
            !changed?.blocked_id ||
            (changed.blocker_id !== profile.id && changed.blocked_id !== profile.id)
          ) return;

          setUserBlocks((current) => {
            if (payload.eventType === "DELETE") {
              return current.filter((item) =>
                item.blocker_id !== changed.blocker_id ||
                item.blocked_id !== changed.blocked_id
              );
            }
            return current.some((item) =>
              item.blocker_id === changed.blocker_id &&
              item.blocked_id === changed.blocked_id
            ) ? current : [...current, changed];
          });

          refreshConversations().catch((refreshError) => {
            setPageError(refreshError.message || "Could not refresh the conversation list.");
          });
        }
      )
      .on(
        "postgres_changes",
        { event: "UPDATE", schema: "public", table: "profile_details" },
        (payload) => {
          const updatedProfile = payload.new;
          if (!updatedProfile?.id) return;

          setConversations((current) => current.map((conversation) => ({
            ...conversation,
            peer: conversation.peer?.id === updatedProfile.id
              ? { ...conversation.peer, ...updatedProfile }
              : conversation.peer,
            members: (conversation.members || []).map((member) =>
              member.user_id === updatedProfile.id ? { ...member, ...updatedProfile } : member
            )
          })));

          if (updatedProfile.id === profile.id) {
            onProfileUpdate((current) => ({ ...current, ...updatedProfile }));
          }
        }
      )
      .on(
        "postgres_changes",
        { event: "UPDATE", schema: "public", table: "profiles" },
        (payload) => {
          const updatedIdentity = payload.new;
          if (!updatedIdentity?.id) return;

          if (updatedIdentity.is_deleted) {
            const deletedPeer = {
              id: updatedIdentity.id,
              username: updatedIdentity.username,
              is_deleted: true,
              detailsHidden: false
            };
            setConversations((current) => current.map((conversation) => ({
              ...conversation,
              peer: conversation.peer?.id === updatedIdentity.id ? deletedPeer : conversation.peer,
              members: (conversation.members || []).map((member) =>
                member.user_id === updatedIdentity.id ? { ...member, ...deletedPeer } : member
              )
            })));
            setProfileDialogProfile((current) =>
              current?.id === updatedIdentity.id ? deletedPeer : current
            );
          } else {
            setConversations((current) => current.map((conversation) => ({
              ...conversation,
              peer: conversation.peer?.id === updatedIdentity.id
                ? { ...conversation.peer, ...updatedIdentity }
                : conversation.peer,
              members: (conversation.members || []).map((member) =>
                member.user_id === updatedIdentity.id ? { ...member, ...updatedIdentity } : member
              )
            })));
          }
        }
      )
      .subscribe();

    return () => {
      supabase.removeChannel(channel);
    };
  }, [profile.id, selectedId, refreshConversations, markConversationRead, onProfileUpdate]);

  useEffect(() => {
    let active = true;
    setPeerTyping(false);
    setTypingUserIds([]);
    typingTimersRef.current.forEach((timer) => clearTimeout(timer));
    typingTimersRef.current.clear();
    setTypingReady(false);
    typingReadyRef.current = false;
    typingActiveRef.current = false;
    typingBroadcastStateRef.current = false;

    if (peerTypingTimerRef.current) {
      clearTimeout(peerTypingTimerRef.current);
      peerTypingTimerRef.current = null;
    }

    if (!selectedId || !settingsLoaded || loadingBlocks || conversationUnavailable) {
      typingChannelRef.current = null;
      return () => {
        active = false;
      };
    }

    const channel = supabase.channel("conversation:" + selectedId, {
      config: {
        private: true,
        presence: { key: profile.id },
        broadcast: { ack: false }
      }
    });
    typingChannelRef.current = channel;

    const syncSelectedPresence = () => {
      if (!active) return;
      const entries = Object.values(channel.presenceState()).flat();
      const onlineIds = new Set(entries.filter((entry) => entry.online === true).map((entry) => entry.user_id));
      const peerIds = (selectedConversation?.members || [])
        .filter((member) => member.user_id !== profile.id && !member.is_deleted)
        .map((member) => member.user_id);
      if (selectedDisconnectTimerRef.current) {
        clearTimeout(selectedDisconnectTimerRef.current);
        selectedDisconnectTimerRef.current = null;
      }
      for (const peerId of peerIds) {
        const existingTimer = selectedOfflineTimersRef.current.get(peerId);
        if (onlineIds.has(peerId)) {
          if (existingTimer) clearTimeout(existingTimer);
          selectedOfflineTimersRef.current.delete(peerId);
          setOnlineUsers((current) => current[peerId] === true ? current : { ...current, [peerId]: true });
        } else if (!existingTimer) {
          const timer = setTimeout(() => {
            selectedOfflineTimersRef.current.delete(peerId);
            if (!active) return;
            setOnlineUsers((current) => current[peerId] === false ? current : { ...current, [peerId]: false });
          }, 1400);
          selectedOfflineTimersRef.current.set(peerId, timer);
        }
      }
    };

    const receiveTyping = ({ payload }) => {
      const senderId = payload?.user_id;
      if (!active || !senderId || senderId === profile.id) return;
      if (!(selectedConversation?.members || []).some((member) => member.user_id === senderId)) return;
      if (userBlocks.some((block) =>
        (block.blocker_id === profile.id && block.blocked_id === senderId) ||
        (block.blocker_id === senderId && block.blocked_id === profile.id)
      )) return;

      if (payload.typing === true) {
        setTypingUserIds((current) => current.includes(senderId) ? current : [...current, senderId]);
        setPeerTyping(true);
        const previousTimer = typingTimersRef.current.get(senderId);
        if (previousTimer) clearTimeout(previousTimer);
        const timer = setTimeout(() => {
          typingTimersRef.current.delete(senderId);
          if (!active) return;
          setTypingUserIds((current) => {
            const next = current.filter((id) => id !== senderId);
            setPeerTyping(next.length > 0);
            return next;
          });
        }, 6500);
        typingTimersRef.current.set(senderId, timer);
      } else if (payload.typing === false) {
        const previousTimer = typingTimersRef.current.get(senderId);
        if (previousTimer) clearTimeout(previousTimer);
        typingTimersRef.current.delete(senderId);
        setTypingUserIds((current) => {
          const next = current.filter((id) => id !== senderId);
          setPeerTyping(next.length > 0);
          return next;
        });
      }
    };

    channel
      .on("presence", { event: "sync" }, syncSelectedPresence)
      .on("presence", { event: "join" }, syncSelectedPresence)
      .on("presence", { event: "leave" }, syncSelectedPresence)
      .on("broadcast", { event: "typing" }, receiveTyping)
      .on(
        "postgres_changes",
        {
          event: "*",
          schema: "public",
          table: "conversation_reads",
          filter: "conversation_id=eq." + selectedId
        },
        () => {
          fetchConversationReads(selectedId)
            .then((readMap) => {
              if (active) setConversationReads(readMap);
            })
            .catch((error) => {
              if (active) setPageError(error.message || "Could not refresh read receipts.");
            });
        }
      )
      .subscribe(async (status) => {
        if (!active) return;
        if (status === "SUBSCRIBED") {
          try {
            if (!hideOnlineStatus) {
              const trackStatus = await channel.track({ user_id: profile.id, online: true });
              if (trackStatus === "error") throw new Error("Presence tracking was rejected.");
            }
            if (!active) return;
            syncSelectedPresence();
            typingReadyRef.current = true;
            setTypingReady(true);
            if (draftRef.current.trim() && typingActiveRef.current) {
              sendTypingBroadcast(true, true);
            }
          } catch {
            if (active) {
              typingReadyRef.current = false;
              setTypingReady(false);
              setPageError("Live conversation status could not be published. Reconnecting…");
            }
          }
        } else if (status === "CHANNEL_ERROR" || status === "TIMED_OUT" || status === "CLOSED") {
          typingReadyRef.current = false;
          setTypingReady(false);
          setPeerTyping(false);
          setTypingUserIds([]);
          const peers = (selectedConversation?.members || [])
            .filter((member) => member.user_id !== profile.id)
            .map((member) => member.user_id);
          setOnlineUsers((current) => {
            const next = { ...current };
            peers.forEach((peerId) => { next[peerId] = false; });
            return next;
          });
        }
      });

    const stopWhenHidden = () => {
      if (document.visibilityState === "hidden") stopLocalTyping();
    };
    document.addEventListener("visibilitychange", stopWhenHidden);

    return () => {
      active = false;
      document.removeEventListener("visibilitychange", stopWhenHidden);
      if (typingBroadcastStateRef.current === true) {
        channel.send({
          type: "broadcast",
          event: "typing",
          payload: {
            user_id: profile.id,
            typing: false,
            sent_at: Date.now()
          }
        });
      }
      typingReadyRef.current = false;
      setTypingReady(false);
      setPeerTyping(false);
      setTypingUserIds([]);
      typingTimersRef.current.forEach((timer) => clearTimeout(timer));
      typingTimersRef.current.clear();
      if (peerTypingTimerRef.current) {
        clearTimeout(peerTypingTimerRef.current);
        peerTypingTimerRef.current = null;
      }
      selectedOfflineTimersRef.current.forEach((timer) => clearTimeout(timer));
      selectedOfflineTimersRef.current.clear();
      if (selectedDisconnectTimerRef.current) {
        clearTimeout(selectedDisconnectTimerRef.current);
        selectedDisconnectTimerRef.current = null;
      }
      if (typingStopTimerRef.current) {
        clearTimeout(typingStopTimerRef.current);
        typingStopTimerRef.current = null;
      }
      if (typingHeartbeatTimerRef.current) {
        clearTimeout(typingHeartbeatTimerRef.current);
        typingHeartbeatTimerRef.current = null;
      }
      typingActiveRef.current = false;
      typingBroadcastStateRef.current = false;
      setLocalTypingActive(false);
      if (typingChannelRef.current === channel) typingChannelRef.current = null;
      supabase.removeChannel(channel);
    };
  }, [
    selectedId,
    selectedPeerId,
    selectedConversation,
    profile.id,
    fetchConversationReads,
    conversationUnavailable,
    loadingBlocks,
    sendTypingBroadcast,
    stopLocalTyping,
    hideOnlineStatus,
    settingsLoaded
  ]);

  useEffect(() => {
    const handleVisibilityChange = () => {
      if (
        document.visibilityState === "visible" &&
        selectedId &&
        messagesRef.current.length > 0
      ) {
        markConversationRead(selectedId).catch((error) => {
          setPageError(error.message || "Could not update the read receipt.");
        });
      }
    };

    document.addEventListener("visibilitychange", handleVisibilityChange);
    return () => document.removeEventListener("visibilitychange", handleVisibilityChange);
  }, [selectedId, markConversationRead]);

  useEffect(() => {
    endOfMessagesRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, [messages, peerTyping, localTypingActive, showOwnTypingIndicator]);

  const sortedConversations = useMemo(() => {
    return [...conversations].sort((first, second) => {
      const firstTime = lastMessages[first.id]?.created_at || first.created_at;
      const secondTime = lastMessages[second.id]?.created_at || second.created_at;
      return new Date(secondTime).getTime() - new Date(firstTime).getTime();
    });
  }, [conversations, lastMessages]);

  const latestOwnMessage = [...messages].reverse().find((message) => message.sender_id === profile.id);
  const peerReadAt = selectedConversation?.peer?.id
    ? conversationReads[selectedConversation.peer.id]?.last_read_at
    : null;
  const latestOwnMessageIsRead = Boolean(
    latestOwnMessage &&
    peerReadAt &&
    new Date(peerReadAt).getTime() >= new Date(latestOwnMessage.created_at).getTime()
  );

  async function startConversation(rawUsername) {
    const cleanUsername = rawUsername.trim().replace(/^@/, "").toLowerCase();
    if (!/^[a-z0-9_]{3,24}$/.test(cleanUsername)) {
      throw new Error("Enter a valid username.");
    }

    const { data: target, error: profileError } = await supabase
      .from("profiles")
      .select("id, username, is_deleted")
      .eq("username", cleanUsername)
      .maybeSingle();

    if (profileError) throw profileError;
    if (!target) throw new Error("We couldn't find that username.");
    if (target.id === profile.id) throw new Error("You can't start a conversation with yourself.");

    const [userA, userB] = [profile.id, target.id].sort();
    const findExisting = () => supabase
      .from("conversations")
      .select("id, user_a, user_b, created_at")
      .eq("user_a", userA)
      .eq("user_b", userB)
      .maybeSingle();

    const existingResult = await findExisting();
    if (existingResult.error) throw existingResult.error;
    if (target.is_deleted && !existingResult.data) {
      throw new Error("That account has been deleted. You can only view conversations that already existed.");
    }

    let conversation = existingResult.data;
    if (!conversation) {
      const { data: blockRows, error: blockError } = await supabase
        .from("user_blocks")
        .select("blocker_id, blocked_id")
        .or(
          "and(blocker_id.eq." + profile.id + ",blocked_id.eq." + target.id + ")," +
          "and(blocker_id.eq." + target.id + ",blocked_id.eq." + profile.id + ")"
        )
        .limit(1);

      if (blockError) throw blockError;
      if (blockRows?.length) {
        throw new Error("You can't start a conversation with this person because one of you has blocked the other.");
      }

      const createResult = await supabase
        .from("conversations")
        .insert({ user_a: userA, user_b: userB })
        .select("id, user_a, user_b, created_at")
        .single();

      if (createResult.error) {
        if (createResult.error.code !== "23505") throw createResult.error;
        const retryResult = await findExisting();
        if (retryResult.error || !retryResult.data) {
          throw retryResult.error || createResult.error;
        }
        conversation = retryResult.data;
      } else {
        conversation = createResult.data;
      }
    }

    await refreshConversations();
    setSelectedId(conversation.id);
    setNewMessageOpen(false);
  }



  async function createGroup(title, memberIds) {
    const { data, error } = await supabase.functions.invoke("manage-groups", {
      body: { action: "create", title, member_ids: memberIds }
    });
    if (error) throw new Error(await readFunctionErrorMessage(error, "The group couldn't be created."));
    if (!data?.conversation?.id) throw new Error("The group wasn't created. Please try again.");
    await refreshConversations();
    setSelectedId(data.conversation.id);
    setNewGroupOpen(false);
  }

  async function performGroupAction(action, extra = {}) {
    if (!selectedConversation || !isGroupConversation || groupActionBusy) return false;
    setGroupActionBusy(true);
    setGroupDialogError("");
    setGroupDialogWarning("");
    try {
      const { data, error } = await supabase.functions.invoke("manage-groups", {
        body: { action, conversation_id: selectedConversation.id, ...extra }
      });
      if (error) throw new Error(await readFunctionErrorMessage(error, "The group action couldn't be completed."));
      if (action === "leave") {
        setGroupInfoOpen(false);
        setSelectedId(null);
      } else if (data?.conversation?.id) {
        setConversations((current) => current.map((item) =>
          item.id === data.conversation.id ? { ...item, ...data.conversation } : item
        ));
      }
      if (typeof data?.cleanupWarning === "string") setGroupDialogWarning(data.cleanupWarning);
      try {
        await refreshConversations();
      } catch (refreshError) {
        setPageError(refreshError.message || "The group was updated, but the conversation list could not refresh.");
      }
      return true;
    } catch (error) {
      setGroupDialogError(error.message || "The group action couldn't be completed.");
      return false;
    } finally {
      setGroupActionBusy(false);
    }
  }

  async function addGroupMember() {
    const cleanUsername = groupUsername.trim().replace(/^@/, "").toLowerCase();
    if (!/^[a-z0-9_]{3,24}$/.test(cleanUsername)) {
      setGroupDialogError("Enter a valid username.");
      return;
    }
    const { data: target, error } = await supabase
      .from("profiles")
      .select("id, username, is_deleted")
      .eq("username", cleanUsername)
      .maybeSingle();
    if (error) {
      setGroupDialogError(error.message || "That account couldn't be found.");
      return;
    }
    if (!target || target.is_deleted) {
      setGroupDialogError("We couldn't find an active account with that username.");
      return;
    }
    const ok = await performGroupAction("add-member", { user_id: target.id });
    if (ok) setGroupUsername("");
  }

  async function renameGroup() {
    const cleanTitle = groupTitleDraft.trim();
    if (!cleanTitle || cleanTitle.length > 60) {
      setGroupDialogError("Group names must contain 1–60 characters.");
      return;
    }
    await performGroupAction("rename", { title: cleanTitle });
  }


  async function handleGroupPhotoSelection(event) {
    const file = event.target.files?.[0];
    event.target.value = "";
    const target = selectedConversation;
    if (!file || !target || target.conversation_type !== "group") return;
    if (myGroupMembership?.role !== "owner") {
      setGroupDialogError("Only the group owner can change the group photo.");
      return;
    }

    setGroupPhotoBusy(true);
    setGroupDialogError("");
    setGroupDialogWarning("");
    let uploadedPath = null;
    let photoSaved = false;
    try {
      const preparedPhoto = await prepareGroupPhoto(file);
      if (selectedIdRef.current !== target.id) {
        throw new Error("The selected group changed. Please choose the photo again.");
      }

      const formData = new FormData();
      formData.set("conversation_id", target.id);
      formData.set("photo", preparedPhoto, "group-photo.jpg");
      const { data: uploadResult, error: uploadError } = await supabase.functions.invoke(
        "upload-group-photo",
        { body: formData }
      );
      if (uploadError) {
        throw new Error(await readFunctionErrorMessage(
          uploadError,
          "The group photo couldn't be uploaded."
        ));
      }
      if (!uploadResult?.path || uploadResult.contentType !== "image/jpeg") {
        throw new Error("The group photo upload didn't return a valid image.");
      }
      uploadedPath = uploadResult.path;

      const saved = await performGroupAction("set-photo", { photo_path: uploadedPath });
      if (!saved) throw new Error("The group photo couldn't be saved. Please try again.");
      photoSaved = true;
    } catch (error) {
      if (uploadedPath && !photoSaved) {
        const { error: cleanupError } = await supabase.functions.invoke("manage-groups", {
          body: {
            action: "cleanup-photo",
            conversation_id: target.id,
            photo_path: uploadedPath
          }
        });
        if (cleanupError) console.warn("Could not clean up an unused group photo:", cleanupError.message);
      }
      setGroupDialogError((current) => current || error.message || "The group photo couldn't be uploaded.");
    } finally {
      setGroupPhotoBusy(false);
    }
  }

  async function removeGroupPhoto() {
    await performGroupAction("set-photo", { photo_path: null });
  }

  async function handlePhotoSelection(event) {
    const file = event.target.files?.[0];
    const targetConversationId = selectedId;
    event.target.value = "";
    if (!file || !targetConversationId) return;

    setPhotoError("");
    setPhotoPreparing(true);
    try {
      const preparedPhoto = await prepareMessagePhoto(file);
      if (selectedIdRef.current !== targetConversationId) return;
      const previewUrl = URL.createObjectURL(preparedPhoto);
      setSelectedPhoto({ file: preparedPhoto, previewUrl });
    } catch (error) {
      setPhotoError(error.message || "Only supported still photos can be sent.");
    } finally {
      setPhotoPreparing(false);
    }
  }

  async function sendMessage(event) {
    event.preventDefault();
    const body = draft.trim();
    const targetConversationId = selectedId;
    const photo = selectedPhoto?.file || null;
    if ((!body && !photo) || !targetConversationId || sending || photoPreparing || loadingBlocks || conversationUnavailable) return;

    stopLocalTyping();
    setSending(true);
    setPageError("");
    let uploadedPhotoPath = null;

    try {
      if (photo) {
        const formData = new FormData();
        formData.set("conversation_id", targetConversationId);
        formData.set("photo", photo, "photo.jpg");

        const { data: uploadResult, error: uploadError } = await supabase.functions.invoke(
          "upload-message-photo",
          { body: formData }
        );
        if (uploadError) {
          let uploadMessage = uploadError.message || "The photo upload failed. Please try again.";
          try {
            if (uploadError.context && typeof uploadError.context.clone === "function") {
              const responseBody = await uploadError.context.clone().json();
              if (typeof responseBody?.error === "string") uploadMessage = responseBody.error;
            }
          } catch {
            // Keep the SDK error when the response body isn't JSON.
          }
          throw new Error(uploadMessage);
        }
        if (!uploadResult?.path || uploadResult.contentType !== "image/jpeg") {
          throw new Error("The photo upload didn't return a valid image.");
        }
        uploadedPhotoPath = uploadResult.path;
      }

      const { data: sendResult, error } = await supabase.functions.invoke(
        "moderate-content",
        {
          body: {
            action: "send-message",
            conversation_id: targetConversationId,
            body,
            image_path: uploadedPhotoPath
          }
        }
      );

      if (error) {
        throw new Error(await readFunctionErrorMessage(error, "Your message couldn't be sent."));
      }
      if (!sendResult?.message) throw new Error("The message was not saved.");
      const data = sendResult.message;

      if (selectedIdRef.current === targetConversationId) {
        setDraft("");
        setSelectedPhoto(null);
        setPhotoError("");
        setMessages((current) =>
          current.some((item) => item.id === data.id) ? current : [...current, data]
        );
      }
      setLastMessages((current) => ({ ...current, [targetConversationId]: data }));
    } catch (error) {
      if (uploadedPhotoPath) {
        const { error: cleanupError } = await supabase
          .storage.from(MESSAGE_PHOTO_BUCKET).remove([uploadedPhotoPath]);
        if (cleanupError) {
          setPageError(
            (error.message || "Your message couldn't be sent.") +
            " The uploaded photo could not be cleaned up."
          );
        } else {
          setPageError(error.message || "Your message couldn't be sent.");
        }
      } else {
        setPageError(error.message || "Your message couldn't be sent.");
      }
    } finally {
      setSending(false);
    }
  }

  function requestBlockAction(action) {
    if (!selectedConversation?.peer) return;
    setBlockMenuAnchor(null);
    setBlockDialogTarget({
      action,
      peer: {
        id: selectedConversation.peer.id,
        username: selectedConversation.peer.username
      }
    });
  }

  async function confirmBlockAction() {
    if (!blockDialogTarget || blockBusy) return;

    setBlockBusy(true);
    setPageError("");
    const { action, peer } = blockDialogTarget;

    if (action === "block") {
      const { data, error } = await supabase
        .from("user_blocks")
        .insert({ blocker_id: profile.id, blocked_id: peer.id })
        .select("blocker_id, blocked_id, created_at")
        .single();

      if (error && error.code !== "23505") {
        setPageError(error.message || "This person couldn't be blocked.");
      } else {
        if (data) {
          setUserBlocks((current) => current.some((item) =>
            item.blocker_id === data.blocker_id && item.blocked_id === data.blocked_id
          ) ? current : [...current, data]);
        }
        setBlockDialogTarget(null);
      }
    } else {
      const { error } = await supabase
        .from("user_blocks")
        .delete()
        .eq("blocker_id", profile.id)
        .eq("blocked_id", peer.id);

      if (error) {
        setPageError(error.message || "This person couldn't be unblocked.");
      } else {
        setUserBlocks((current) => current.filter((item) =>
          item.blocker_id !== profile.id || item.blocked_id !== peer.id
        ));
        setBlockDialogTarget(null);
      }
    }

    setBlockBusy(false);
  }

  async function updateConversationModeration(action) {
    if (!selectedConversation || moderationBusy) return;

    setModerationBusy(true);
    setModerationError("");
    setModerationSuccess("");
    try {
      const { data, error } = await supabase.functions.invoke("conversation-moderation", {
        body: {
          action,
          conversation_id: selectedConversation.id,
        },
      });

      if (error) {
        setModerationError(await readFunctionErrorMessage(
          error,
          "The chat moderation setting couldn't be updated. Please try again."
        ));
        return;
      }
      if (!data?.conversation?.id) {
        setModerationError("The chat moderation setting couldn't be updated. Please refresh and try again.");
        return;
      }

      setConversations((current) => current.map((item) => (
        item.id === data.conversation.id
          ? { ...item, ...data.conversation }
          : item
      )));

      if (action === "accept-unrestricted" && isGroupConversation) {
        const accepted = Number(data.accepted_count || 0);
        const required = Number(data.required_count || 0);
        if (data.conversation.moderation_mode === "unrestricted") {
          setAcceptedGroupConsentKey("");
          setModerationSuccess("Everyone agreed. AI moderation is now off for this group.");
        } else {
          setAcceptedGroupConsentKey(data.conversation.id + ":" + data.conversation.unrestricted_requested_by);
          const remaining = Math.max(0, required - accepted);
          setModerationSuccess(
            "Your agreement was saved. " + accepted + " of " + required +
            " members have agreed. Waiting for " + remaining +
            (remaining === 1 ? " more member." : " more members.") +
            " The group remains Protected."
          );
        }
      } else if (action === "accept-unrestricted") {
        setModerationSuccess("Your agreement was saved. This conversation is now Unrestricted.");
      } else if (action === "request-unrestricted") {
        setAcceptedGroupConsentKey("");
        setModerationSuccess("Your request was sent. AI moderation stays on until everyone agrees.");
      } else if (action === "decline-unrestricted") {
        setAcceptedGroupConsentKey("");
        setModerationSuccess("The request was declined. This conversation remains Protected.");
      } else if (action === "cancel-unrestricted") {
        setAcceptedGroupConsentKey("");
        setModerationSuccess("Your request was cancelled. This conversation remains Protected.");
      } else if (action === "set-protected") {
        setAcceptedGroupConsentKey("");
        setModerationSuccess("AI moderation is back on for this conversation.");
      }
    } catch (error) {
      setModerationError(error.message || "The chat moderation setting couldn't be updated.");
    } finally {
      setModerationBusy(false);
    }
  }

  function openMessageMenu(event, message) {
    setMessageActionTarget(message);
    setMessageMenuAnchor(event.currentTarget);
  }

  function closeMessageMenu() {
    setMessageMenuAnchor(null);
  }

  function beginEditingMessage() {
    if (!messageActionTarget) return;
    setEditingMessage(messageActionTarget);
    setEditBody(messageActionTarget.body);
    setMessageMenuAnchor(null);
  }

  async function saveEditedMessage(event) {
    event.preventDefault();
    const body = editBody.trim();
    if (!body || !editingMessage || editBusy) return;

    setEditBusy(true);
    setPageError("");
    try {
      const { data: editResult, error } = await supabase.functions.invoke(
        "moderate-content",
        { body: { action: "edit-message", message_id: editingMessage.id, body } }
      );
      if (error) {
        setPageError(await readFunctionErrorMessage(error, "Your message couldn't be edited."));
      } else if (!editResult?.message) {
        setPageError("Your message couldn't be edited. Please try again.");
      } else {
        const data = editResult.message;
        setMessages((current) =>
          current.map((item) => item.id === data.id ? data : item)
        );
        setLastMessages((current) => (
          current[data.conversation_id]?.id === data.id
            ? { ...current, [data.conversation_id]: data }
            : current
        ));
        setEditingMessage(null);
        setEditBody("");
        setMessageActionTarget(null);
      }
    } catch (editError) {
      setPageError(editError.message || "Your message couldn't be edited.");
    } finally {
      setEditBusy(false);
    }
  }

  async function confirmDeleteMessage() {
    if (!messageToDelete || deleteBusy) return;

    setDeleteBusy(true);
    setPageError("");
    setPageWarning("");
    try {
      const { data, error } = await supabase.functions.invoke("delete-message", {
        body: { message_id: messageToDelete.id }
      });

      if (error) {
        let message = error.message || "Your message couldn't be deleted.";
        const response = error.context;
        if (response && typeof response.clone === "function") {
          try {
            const body = await response.clone().json();
            if (typeof body?.error === "string") message = body.error;
          } catch {
            // Keep the function client's message when the response isn't JSON.
          }
        }
        setPageError(message);
        return;
      }

      if (!data?.deleted) {
        setPageError("Your message couldn't be deleted. Please try again.");
        return;
      }

      setMessages((current) => current.filter((item) => item.id !== messageToDelete.id));
      setMessageToDelete(null);
      setMessageActionTarget(null);
      setPageWarning(
        data.photoCleanupPending
          ? "The message was deleted. Its photo is queued for cleanup and will be retried automatically."
          : ""
      );
      refreshConversations().catch((refreshError) => {
        setPageError(refreshError.message || "The message was deleted, but the conversation list couldn't refresh.");
      });
    } catch (deleteError) {
      setPageError(deleteError.message || "Your message couldn't be deleted.");
    } finally {
      setDeleteBusy(false);
    }
  }

  async function updateHideOnlineStatus(nextValue) {
    if (!settingsLoaded || settingsSaving) return;
    const previousValue = hideOnlineStatus;
    setHideOnlineStatus(nextValue);
    setSettingsSaving(true);
    setSettingsError("");

    const { error } = await supabase
      .from("user_settings")
      .upsert({
        user_id: profile.id,
        hide_online_status: nextValue,
        updated_at: new Date().toISOString()
      }, { onConflict: "user_id" });

    if (error) {
      setHideOnlineStatus(previousValue);
      setSettingsError(error.message || "Your privacy setting could not be saved.");
    }
    setSettingsSaving(false);
  }

  async function confirmAccountDeletion(confirmation) {
    if (confirmation !== profile.username || deleteAccountBusy) return;

    setDeleteAccountBusy(true);
    setDeleteAccountError("");
    try {
      const { error } = await supabase.functions.invoke("delete-account", {
        body: { confirmation }
      });
      if (error) {
        let message = error.message || "Your account could not be deleted.";
        try {
          if (error.context && typeof error.context.clone === "function") {
            const responseBody = await error.context.clone().json();
            if (typeof responseBody?.error === "string") message = responseBody.error;
          }
        } catch {
          // Keep the SDK's message when the response body isn't JSON.
        }
        throw new Error(message);
      }

      // The Auth user has been permanently removed on the server. Clear only
      // this browser's local session so the app returns to the sign-in screen.
      const { error: signOutError } = await supabase.auth.signOut({ scope: "local" });
      if (signOutError) throw signOutError;
    } catch (deletionError) {
      setDeleteAccountError(deletionError.message || "Your account could not be deleted. Please try again.");
      setDeleteAccountBusy(false);
    }
  }


  return (
    <Box className="app-shell">
      <Box className="app-toolbar">
        <Toolbar disableGutters sx={{ minHeight: 64 }}>
          <ForumOutlinedIcon color="primary" sx={{ mr: 1.5 }} />
          <Typography variant="h6" component="div" sx={{ flexGrow: 1 }}>
            MUI Messages
          </Typography>
          <Stack direction="row" spacing={1} alignItems="center">
            <ColorModeButton colorMode={colorMode} onToggleColorMode={onToggleColorMode} />
            <Tooltip title="Settings">
              <IconButton
                aria-label="Settings"
                onClick={() => setSettingsOpen(true)}
                sx={{
                  width: 42,
                  height: 42,
                  minWidth: 42,
                  minHeight: 42,
                  flex: "0 0 42px",
                  p: 1,
                  borderRadius: "50%",
                  boxSizing: "border-box"
                }}
              >
                <SettingsOutlinedIcon />
              </IconButton>
            </Tooltip>
            <Tooltip title="Open your profile">
              <IconButton
                aria-label="Open your profile"
                onClick={() => setProfileDialogProfile(profile)}
                size="small"
              >
                <ProfileAvatar profile={profile} sx={{ width: 32, height: 32 }} />
              </IconButton>
            </Tooltip>
            <Box sx={{ display: { xs: "none", sm: "block" } }}>
              <Typography variant="body2">{profile.display_name}</Typography>
              <Typography variant="caption" color="text.secondary">@{profile.username}</Typography>
            </Box>
            <Tooltip title="Sign out">
              <Button color="inherit" size="small" startIcon={<LogoutIcon />} aria-label="Sign out" onClick={onSignOut}>
                <Box sx={{ display: { xs: "none", sm: "inline" } }}>Sign out</Box>
              </Button>
            </Tooltip>
          </Stack>
        </Toolbar>
      </Box>

      {pageError && (
        <Box className="page-alert">
          <Alert
            severity="error"
            action={
              <Tooltip title="Close">
                <IconButton
                  aria-label="Close"
                  color="inherit"
                  size="small"
                  onClick={() => setPageError("")}
                >
                  <CloseIcon fontSize="small" />
                </IconButton>
              </Tooltip>
            }
          >
            {pageError}
          </Alert>
        </Box>
      )}
      {pageWarning && (
        <Box className="page-alert">
          <Alert severity="warning" onClose={() => setPageWarning("")}>{pageWarning}</Alert>
        </Box>
      )}

      <Paper variant="outlined" className="workspace">
        <Box
          className="conversation-sidebar"
          sx={{ display: { xs: selectedId ? "none" : "flex", md: "flex" } }}
        >
          <Box className="conversation-sidebar-header" sx={{ px: 2, py: 2, display: "flex", alignItems: "center", justifyContent: "space-between" }}>
            <Typography variant="h6">Messages</Typography>
            <Stack direction="row" spacing={0.5} alignItems="center">
              <Button size="small" startIcon={<AddIcon />} onClick={() => setNewMessageOpen(true)}>
                New
              </Button>
              <Tooltip title="New group">
                <IconButton aria-label="New group" size="small" onClick={() => setNewGroupOpen(true)}>
                  <GroupAddOutlinedIcon />
                </IconButton>
              </Tooltip>
            </Stack>
          </Box>
          <Divider />
          <Box sx={{ flex: 1, minHeight: 0, overflowY: "auto" }}>
            {loadingConversations ? (
              <Box sx={{ display: "flex", justifyContent: "center", p: 4 }}>
                <CircularProgress size={24} />
              </Box>
            ) : sortedConversations.length === 0 ? (
              <Stack spacing={1} alignItems="center" sx={{ px: 3, py: 5 }}>
                <Typography color="text.secondary" textAlign="center">
                  No conversations yet.
                </Typography>
                <Stack direction="row" spacing={1}>
                  <Button size="small" onClick={() => setNewMessageOpen(true)}>
                    Start a message
                  </Button>
                  <Button size="small" startIcon={<GroupAddOutlinedIcon />} onClick={() => setNewGroupOpen(true)}>
                    New group
                  </Button>
                </Stack>
              </Stack>
            ) : (
              <List disablePadding>
                {sortedConversations.map((conversation) => {
                  const isGroup = conversation.conversation_type === "group";
                  const members = conversation.members || [];
                  const peer = visibleProfileFor(conversation.peer, userBlocks, profile.id);
                  const peerBlocked = userBlocks.some((block) =>
                    (block.blocker_id === profile.id && block.blocked_id === peer?.id) ||
                    (block.blocker_id === peer?.id && block.blocked_id === profile.id)
                  );
                  const lastMessage = lastMessages[conversation.id];
                  return (
                    <ListItemButton
                      key={conversation.id}
                      selected={conversation.id === selectedId}
                      onClick={() => setSelectedId(conversation.id)}
                      sx={{ px: 2, py: 1.5, alignItems: "flex-start" }}
                    >
                      <ListItemAvatar sx={{ minWidth: 48 }}>
                        {isGroup ? (
                          <GroupPhotoAvatar photoPath={conversation.photo_path} size={40} />
                        ) : (
                          <PresenceAvatar
                            profile={peer}
                            online={Boolean(peer?.id && !peer.is_deleted && !peerBlocked && onlineUsers[peer.id])}
                          />
                        )}
                      </ListItemAvatar>
                      <ListItemText
                        primary={isGroup
                          ? (conversation.title || "Group chat")
                          : (peer?.display_name || (peer?.username ? "@" + peer.username : "Unknown user"))}
                        secondary={
                          isGroup
                            ? (members.length + " members") + (lastMessage
                                ? " · " + (lastMessage.sender_id === profile.id ? "You: " : (visibleProfileFor(members.find((m) => m.user_id === lastMessage.sender_id), userBlocks, profile.id)?.display_name ||
                                  visibleProfileFor(members.find((m) => m.user_id === lastMessage.sender_id), userBlocks, profile.id)?.username ||
                                  "Member") + ": ") + messagePreview(lastMessage)
                                : "")
                            : peer?.is_deleted
                              ? "Account deleted" + (lastMessage ? " · " + (lastMessage.sender_id === profile.id ? "You: " : "") + messagePreview(lastMessage) : "")
                              : lastMessage
                                ? (lastMessage.sender_id === profile.id ? "You: " : "") + messagePreview(lastMessage)
                                : peer ? "@" + peer.username : "Conversation"
                        }
                        primaryTypographyProps={{ noWrap: true }}
                        secondaryTypographyProps={{ noWrap: true }}
                      />
                    </ListItemButton>
                  );
                })}
              </List>
            )}
          </Box>
        </Box>

        <Divider orientation="vertical" flexItem sx={{ display: { xs: "none", md: "block" } }} />

        <Box
          className="chat-panel"
          sx={{ display: { xs: selectedId ? "flex" : "none", md: "flex" } }}
        >
          {selectedConversation ? (
            <>
              <Box className="chat-header" sx={{ px: 2, py: 1.5, display: "flex", alignItems: "center", gap: 1.5 }}>
                <Tooltip title="Back to conversations">
                  <IconButton
                    aria-label="Back to conversations"
                    onClick={() => setSelectedId(null)}
                    sx={{ display: { xs: "inline-flex", md: "none" } }}
                  >
                    <ArrowBackIcon />
                  </IconButton>
                </Tooltip>
                <Tooltip title={isGroupConversation ? "Group information" : "View @" + (selectedConversation.peer?.username || "user") + " profile"}>
                  <IconButton
                    aria-label={isGroupConversation ? "Group information" : "View @" + (selectedConversation.peer?.username || "user") + " profile"}
                    onClick={() => isGroupConversation
                      ? (setGroupDialogError(""), setGroupInfoOpen(true))
                      : setProfileDialogProfile(selectedPeer)}
                    size="small"
                  >
                    {isGroupConversation
                      ? <GroupPhotoAvatar photoPath={selectedConversation?.photo_path} size={36} />
                      : <PresenceAvatar
                          profile={selectedPeer}
                          online={Boolean(selectedPeer?.id && !conversationUnavailable && onlineUsers[selectedPeer.id])}
                        />}
                  </IconButton>
                </Tooltip>
                <Box sx={{ minWidth: 0, flex: 1 }}>
                  <Typography variant="subtitle1">
                    {isGroupConversation
                      ? (selectedConversation.title || "Group chat")
                      : (selectedPeer?.display_name || (selectedPeer?.username ? "@" + selectedPeer.username : "Unknown user"))}
                  </Typography>
                  <Typography
                    variant="caption"
                    color={conversationBlocked ? "text.secondary" : peerTyping ? "primary" : "text.secondary"}
                  >
                    {isGroupConversation
                      ? (peerTyping
                          ? (typingUserIds.length === 1
                              ? ((visibleProfileFor(selectedGroupMembers.find((member) => member.user_id === typingUserIds[0]), userBlocks, profile.id)?.display_name ||
                                  visibleProfileFor(selectedGroupMembers.find((member) => member.user_id === typingUserIds[0]), userBlocks, profile.id)?.username ||
                                  "Someone") + " is typing…")
                              : typingUserIds.length + " people are typing…")
                          : selectedGroupMembers.length + " members")
                      : peerAccountDeleted
                        ? "Account deleted"
                        : conversationBlocked
                          ? (blockedByMe ? "Blocked" : "You can't message this person")
                          : peerTyping
                            ? "typing…"
                            : selectedPeer?.id && !conversationUnavailable && onlineUsers[selectedPeer.id]
                              ? "Online"
                              : "@" + (selectedConversation.peer?.username || "unknown")}
                  </Typography>
                  <Typography variant="caption" color="text.secondary" sx={{ display: "block" }}>
                    {(isGroupConversation ? "Group · " : "") + (selectedConversation.moderation_mode === "unrestricted"
                      ? "Unrestricted chat"
                      : selectedConversation.unrestricted_requested_by
                        ? "Protected chat · request pending"
                        : "Protected chat")}
                  </Typography>
                </Box>
                <Tooltip title="Conversation options">
                  <span>
                    <IconButton
                      aria-label="Conversation options"
                      disabled={loadingBlocks}
                      onClick={(event) => setBlockMenuAnchor(event.currentTarget)}
                    >
                      <MoreVertIcon />
                    </IconButton>
                  </span>
                </Tooltip>
              </Box>
              <Divider />
              {selectedConversation.unrestricted_requested_by && (
                <Alert
                  severity={selectedConversation.unrestricted_requested_by === profile.id ? "info" : "warning"}
                  sx={{ borderRadius: 0, alignItems: "center" }}
                  action={selectedConversation.unrestricted_requested_by !== profile.id ? (
                    <Button
                      size="small"
                      color="inherit"
                      onClick={() => {
                        setModerationError("");
                        setModerationDialogOpen(true);
                      }}
                    >
                      Review
                    </Button>
                  ) : undefined}
                >
                  {isGroupConversation
                    ? (selectedConversation.unrestricted_requested_by === profile.id
                        ? "Your request is waiting for all other active group members. This group remains Protected."
                        : "A group member requested to turn off AI moderation. Every active member must agree before this group becomes Unrestricted.")
                    : (selectedConversation.unrestricted_requested_by === profile.id
                        ? "Your request to turn off AI moderation is waiting for the other participant. This chat remains Protected."
                        : "The other participant requested to turn off AI moderation. This chat remains Protected until you agree.")}
                </Alert>
              )}
              {peerAccountDeleted ? (
                <Alert severity="info" sx={{ borderRadius: 0 }}>
                  This account was deleted. Existing conversation history remains available, but no new messages can be sent.
                </Alert>
              ) : conversationBlocked ? (
                <Alert severity="info" sx={{ borderRadius: 0 }}>
                  {blockedByMe && blockedByPeer
                    ? "You have both blocked each other. Your existing conversation remains visible, but neither of you can send new messages."
                    : blockedByMe
                      ? "You blocked this person. You can still view your existing messages, but neither of you can send new ones."
                      : "This person has blocked you. Their profile details are hidden from you. You can still block them back, and existing messages remain visible."}
                </Alert>
              ) : null}
              <Box className="message-list">
                {loadingMessages ? (
                  <Box sx={{ display: "grid", placeItems: "center", flex: 1 }}>
                    <CircularProgress size={24} />
                  </Box>
                ) : messages.length === 0 && !peerTyping ? (
                  <Box sx={{ display: "grid", placeItems: "center", flex: 1, px: 3 }}>
                    <Stack spacing={1} alignItems="center">
                      <Typography variant="h6">Say hello</Typography>
                      <Typography color="text.secondary" textAlign="center">
                        This is the beginning of your conversation.
                      </Typography>
                    </Stack>
                  </Box>
                ) : (
                  <>
                    {messages.map((message, messageIndex) => {
                      const previousMessage = messages[messageIndex - 1];
                      const firstMessageFromSender = !isGroupConversation ||
                        messageIndex === 0 ||
                        previousMessage?.sender_id !== message.sender_id;
                      const ownMessage = message.sender_id === profile.id;
                      const senderMember = selectedGroupMembers.find((member) => member.user_id === message.sender_id);
                      const senderProfile = ownMessage
                        ? profile
                        : (isGroupConversation ? visibleProfileFor(senderMember, userBlocks, profile.id) : selectedPeer);
                      const senderAvatarUrl = ownMessage ? ownMessageAvatarUrl : (isGroupConversation ? undefined : peerMessageAvatarUrl);

                      return (
                        <Box
                          key={message.id}
                          className={ownMessage
                            ? "message-row message-row--outgoing"
                            : "message-row message-row--incoming"}
                          sx={{
                            display: "flex",
                            alignItems: "center",
                            justifyContent: ownMessage ? "flex-end" : "flex-start",
                            gap: 0.75,
                            width: "100%"
                          }}
                        >
                          {!ownMessage && firstMessageFromSender && (
                            <ProfileAvatar
                              profile={senderProfile}
                              avatarUrl={senderAvatarUrl}
                              sx={{ width: 32, height: 32, flexShrink: 0 }}
                            />
                          )}
                          {!ownMessage && isGroupConversation && !firstMessageFromSender && (
                            <Box sx={{ width: 32, flexShrink: 0 }} />
                          )}
                          <Paper
                            elevation={0}
                            className="message-bubble"
                            sx={{
                              maxWidth: "min(78%, 560px)",
                              minWidth: 0,
                              px: 1.75,
                              py: 1,
                              bgcolor: ownMessage ? "primary.main" : "action.hover",
                              color: ownMessage ? "primary.contrastText" : "text.primary",
                              overflowWrap: "anywhere"
                            }}
                          >
                            {isGroupConversation && firstMessageFromSender && (
                              <Typography variant="caption" sx={{ display: "block", fontWeight: 600, mb: 0.35, opacity: 0.85 }}>
                                {ownMessage ? "You" : (senderProfile?.display_name || (senderProfile?.username ? "@" + senderProfile.username : "Member"))}
                              </Typography>
                            )}
                            {message.image_path && (
                              <MessagePhoto path={message.image_path} onOpen={setPhotoToView} />
                            )}
                            {message.body && (
                              <Typography
                                variant="body1"
                                sx={{ whiteSpace: "pre-wrap", mt: message.image_path ? 1 : 0 }}
                              >
                                {message.body}
                              </Typography>
                            )}
                            <Typography
                              variant="caption"
                              sx={{ display: "block", textAlign: "right", opacity: 0.75, mt: 0.25 }}
                            >
                              {formatMessageTime(message.created_at)}
                              {message.edited_at ? " · Edited" : ""}
                              {ownMessage && message.id === latestOwnMessage?.id
                                ? " · " + (isGroupConversation
                                    ? (selectedGroupMembers.filter((member) =>
                                        member.user_id !== profile.id &&
                                        conversationReads[member.user_id]?.last_read_at &&
                                        new Date(conversationReads[member.user_id].last_read_at).getTime() >= new Date(latestOwnMessage.created_at).getTime()
                                      ).length > 0
                                        ? selectedGroupMembers.filter((member) =>
                                            member.user_id !== profile.id &&
                                            conversationReads[member.user_id]?.last_read_at &&
                                            new Date(conversationReads[member.user_id].last_read_at).getTime() >= new Date(latestOwnMessage.created_at).getTime()
                                          ).length + " read"
                                        : "Sent")
                                    : (latestOwnMessageIsRead ? "Read" : "Sent"))
                                : ""}
                            </Typography>
                          </Paper>
                          {ownMessage && (
                            <Tooltip title="Message actions">
                              <IconButton
                                size="small"
                                aria-label="Message actions"
                                onClick={(event) => openMessageMenu(event, message)}
                                sx={{ mt: 0.25, flexShrink: 0 }}
                              >
                                <MoreVertIcon fontSize="small" />
                              </IconButton>
                            </Tooltip>
                          )}
                          {ownMessage && firstMessageFromSender && (
                            <ProfileAvatar
                              profile={senderProfile}
                              avatarUrl={senderAvatarUrl}
                              sx={{ width: 32, height: 32, flexShrink: 0 }}
                            />
                          )}
                          {ownMessage && isGroupConversation && !firstMessageFromSender && (
                            <Box sx={{ width: 32, flexShrink: 0 }} />
                          )}
                        </Box>
                      );
                    })}
                    {peerTyping && !conversationUnavailable && (
                      <Box
                        className="message-row message-row--incoming"
                        sx={{
                          display: "flex",
                          alignItems: "center",
                          justifyContent: "flex-start",
                          gap: 0.75,
                          width: "100%"
                        }}
                        aria-label={isGroupConversation ? "A group member is typing" : (selectedPeer?.display_name || selectedPeer?.username || "Someone") + " is typing"}
                      >
                        <ProfileAvatar
                          profile={isGroupConversation
                            ? selectedGroupMembers.find((member) => member.user_id === typingUserIds[0])
                            : selectedPeer}
                          avatarUrl={isGroupConversation ? undefined : peerMessageAvatarUrl}
                          sx={{ width: 32, height: 32, flexShrink: 0 }}
                        />
                        <Paper
                          elevation={0}
                          className="typing-message-bubble"
                          sx={{
                            minWidth: 68,
                            px: 1.75,
                            py: 1.35,
                            bgcolor: "action.hover",
                            color: "text.secondary"
                          }}
                        >
                          <TypingDots />
                        </Paper>
                      </Box>
                    )}
                    {showOwnTypingIndicator && localTypingActive && !conversationUnavailable && (
                      <Box
                        className="message-row message-row--outgoing"
                        sx={{
                          display: "flex",
                          alignItems: "center",
                          justifyContent: "flex-end",
                          gap: 0.75,
                          width: "100%"
                        }}
                        aria-label="You are typing"
                      >
                        <Paper
                          elevation={0}
                          className="typing-message-bubble"
                          sx={{
                            minWidth: 68,
                            px: 1.75,
                            py: 1.35,
                            bgcolor: "action.hover",
                            color: "text.secondary"
                          }}
                        >
                          <TypingDots />
                        </Paper>
                        <ProfileAvatar
                          profile={profile}
                          avatarUrl={ownMessageAvatarUrl}
                          sx={{ width: 32, height: 32, flexShrink: 0 }}
                        />
                      </Box>
                    )}
                  </>
                )}
                <div ref={endOfMessagesRef} />
              </Box>

              <Divider />
              {conversationUnavailable ? (
                <Box sx={{ p: 2 }}>
                  <Typography variant="body2" color="text.secondary" textAlign="center">
                    {peerAccountDeleted
                      ? "This account has been deleted. You can still read the existing conversation."
                      : "Messaging is unavailable in this conversation."}
                  </Typography>
                </Box>
              ) : (
                <Box className="message-composer-shell">
                  {selectedPhoto && (
                    <Stack direction="row" spacing={1.25} alignItems="center" sx={{ px: 1.5, pt: 1.25, minWidth: 0 }}>
                      <Box
                        component="img"
                        src={selectedPhoto.previewUrl}
                        alt="Photo ready to send"
                        sx={{ width: 64, height: 64, objectFit: "cover", borderRadius: 1, flexShrink: 0 }}
                      />
                      <Box sx={{ flex: 1, minWidth: 0 }}>
                        <Typography variant="body2">Photo ready to send</Typography>
                        <Typography variant="caption" color="text.secondary">
                          Converted to a still JPEG photo
                        </Typography>
                      </Box>
                      <Tooltip title="Remove photo">
                        <IconButton
                          aria-label="Remove selected photo"
                          onClick={() => {
                            setSelectedPhoto(null);
                            setPhotoError("");
                          }}
                          disabled={sending}
                          sx={{
                            width: 40,
                            height: 40,
                            minWidth: 40,
                            minHeight: 40,
                            flex: "0 0 40px",
                            p: 1,
                            borderRadius: "50%",
                            boxSizing: "border-box"
                          }}
                        >
                          <CloseIcon />
                        </IconButton>
                      </Tooltip>
                    </Stack>
                  )}
                  {photoError && <Alert severity="error" sx={{ mx: 1.5, mt: 1 }}>{photoError}</Alert>}
                  <Box
                    className="message-composer"
                    component="form"
                    onSubmit={sendMessage}
                    sx={{ display: "flex", gap: 1, p: 1.5, alignItems: "flex-end" }}
                  >
                    <input
                      ref={photoInputRef}
                      type="file"
                      accept="image/jpeg,image/png,image/webp,.jpg,.jpeg,.png,.webp"
                      hidden
                      onChange={handlePhotoSelection}
                    />
                    <Tooltip title="Attach a photo">
                      <span>
                        <IconButton
                          type="button"
                          aria-label="Attach a photo"
                          onClick={() => photoInputRef.current?.click()}
                          disabled={sending || photoPreparing || loadingBlocks}
                        >
                          {photoPreparing ? <CircularProgress size={22} /> : <AddPhotoAlternateOutlinedIcon />}
                        </IconButton>
                      </span>
                    </Tooltip>
                    <TextField
                      value={draft}
                      onChange={(event) => handleDraftChange(event.target.value)}
                      placeholder="Write a message"
                      multiline
                      maxRows={4}
                      fullWidth
                      size="small"
                      inputProps={{ maxLength: 4000 }}
                    />
                    <Tooltip title="Send message">
                      <span>
                        <IconButton
                          color="primary"
                          type="submit"
                          aria-label="Send message"
                          disabled={(!draft.trim() && !selectedPhoto) || sending || photoPreparing || loadingBlocks}
                        >
                          {sending ? <CircularProgress size={22} /> : <SendIcon />}
                        </IconButton>
                      </span>
                    </Tooltip>
                  </Box>
                </Box>
              )}
            </>
          ) : (
            <Stack spacing={1} alignItems="center" justifyContent="center" sx={{ flex: 1, p: 3 }}>
              <ForumOutlinedIcon color="disabled" sx={{ fontSize: 44 }} />
              <Typography variant="h6">Your messages</Typography>
              <Typography color="text.secondary" textAlign="center">
                Choose a conversation or start a new one.
              </Typography>
              <Stack direction="row" spacing={1}>
                <Button variant="contained" startIcon={<AddIcon />} onClick={() => setNewMessageOpen(true)}>
                  New message
                </Button>
                <Button variant="outlined" startIcon={<GroupAddOutlinedIcon />} onClick={() => setNewGroupOpen(true)}>
                  New group
                </Button>
              </Stack>
            </Stack>
          )}
        </Box>
      </Paper>

      <ProfileDialog
        open={Boolean(profileDialogProfile)}
        profile={profileForDialog}
        editable={profileDialogProfile?.id === profile.id}
        onClose={() => setProfileDialogProfile(null)}
        onSaved={(updatedProfile) => {
          onProfileUpdate(updatedProfile);
          setProfileDialogProfile(updatedProfile);
          setConversations((current) => current.map((conversation) => (
            conversation.peer?.id === updatedProfile.id
              ? { ...conversation, peer: updatedProfile }
              : conversation
          )));
        }}
      />

      <DeleteAccountDialog
        open={deleteAccountOpen}
        username={profile.username}
        busy={deleteAccountBusy}
        error={deleteAccountError}
        onClose={() => setDeleteAccountOpen(false)}
        onConfirm={confirmAccountDeletion}
      />

      <Dialog open={Boolean(photoToView)} onClose={() => setPhotoToView("")} maxWidth="lg" fullWidth>
        <DialogContent
          sx={{ p: 1, display: "grid", placeItems: "center", bgcolor: "background.default" }}
        >
          {photoToView && (
            <Box
              component="img"
              src={photoToView}
              alt="Shared photo"
              sx={{ display: "block", maxWidth: "100%", maxHeight: "82vh", objectFit: "contain" }}
            />
          )}
        </DialogContent>
      </Dialog>


      <Dialog
        open={groupInfoOpen && isGroupConversation}
        onClose={() => { if (!groupActionBusy) setGroupInfoOpen(false); }}
        fullWidth
        maxWidth="sm"
      >
        <DialogTitle>Group information</DialogTitle>
        <DialogContent>
          <Stack spacing={2} sx={{ pt: 1 }}>
            {groupDialogError && <Alert severity="error">{groupDialogError}</Alert>}
            {groupDialogWarning && <Alert severity="warning">{groupDialogWarning}</Alert>}
            <Stack direction="row" spacing={2} alignItems="center">
              <GroupPhotoAvatar photoPath={selectedConversation?.photo_path} size={80} />
              <Stack spacing={0.75} sx={{ minWidth: 0 }}>
                <Typography variant="subtitle2">Group photo</Typography>
                {myGroupMembership?.role === "owner" ? (
                  <Stack direction="row" spacing={1} useFlexGap flexWrap="wrap">
                    <Button
                      size="small"
                      variant="outlined"
                      startIcon={<AddPhotoAlternateOutlinedIcon />}
                      onClick={() => groupPhotoInputRef.current?.click()}
                      disabled={groupActionBusy || groupPhotoBusy}
                    >
                      {groupPhotoBusy ? "Uploading…" : selectedConversation?.photo_path ? "Change photo" : "Add photo"}
                    </Button>
                    {selectedConversation?.photo_path && (
                      <Button
                        size="small"
                        color="error"
                        onClick={removeGroupPhoto}
                        disabled={groupActionBusy || groupPhotoBusy}
                      >
                        Remove photo
                      </Button>
                    )}
                    <input
                      ref={groupPhotoInputRef}
                      type="file"
                      accept="image/jpeg,image/png,image/webp"
                      hidden
                      onChange={handleGroupPhotoSelection}
                    />
                  </Stack>
                ) : (
                  <Typography variant="caption" color="text.secondary">
                    Only the group owner can change this photo.
                  </Typography>
                )}
              </Stack>
            </Stack>
            <Divider />
            {canManageGroup && (
              <Stack direction={{ xs: "column", sm: "row" }} spacing={1} alignItems={{ sm: "flex-start" }}>
                <TextField
                  label="Group name"
                  value={groupTitleDraft}
                  onChange={(event) => setGroupTitleDraft(event.target.value)}
                  inputProps={{ maxLength: 60 }}
                  fullWidth
                  size="small"
                  disabled={groupActionBusy}
                />
                <Button
                  variant="outlined"
                  onClick={renameGroup}
                  disabled={groupActionBusy || groupPhotoBusy || !groupTitleDraft.trim() || groupTitleDraft.trim() === selectedConversation?.title}
                >
                  Save
                </Button>
              </Stack>
            )}
            <Typography variant="subtitle2">Members ({selectedGroupMembers.length})</Typography>
            <List disablePadding>
              {selectedGroupMembers.map((member) => {
                const visibleMember = visibleProfileFor(member, userBlocks, profile.id);
                const memberBlocked = userBlocks.some((block) =>
                  (block.blocker_id === profile.id && block.blocked_id === member.user_id) ||
                  (block.blocker_id === member.user_id && block.blocked_id === profile.id)
                );
                const memberName = member.user_id === profile.id
                  ? (member.display_name || "You")
                  : visibleMember?.detailsHidden
                    ? "@" + (visibleMember.username || "user")
                    : (visibleMember?.display_name || (visibleMember?.username ? "@" + visibleMember.username : "Member"));
                return (
                  <ListItemButton key={member.user_id} disableRipple sx={{ px: 0, cursor: "default" }}>
                    <ListItemAvatar>
                      <PresenceAvatar
                        profile={visibleMember}
                        online={Boolean(member.user_id !== profile.id && !member.is_deleted && !memberBlocked && onlineUsers[member.user_id])}
                        sx={{ width: 36, height: 36 }}
                      />
                    </ListItemAvatar>
                    <ListItemText
                      primary={memberName}
                      secondary={"@" + member.username + " · " + (member.role === "owner" ? "Owner" : member.role === "admin" ? "Admin" : "Member")}
                    />
                    {canManageGroup &&
                      member.role !== "owner" &&
                      member.user_id !== profile.id &&
                      (myGroupMembership?.role === "owner" || member.role === "member") && (
                      <Stack direction="row" spacing={0.25} useFlexGap sx={{ flexWrap: "wrap", justifyContent: "flex-end" }}>
                        {myGroupMembership?.role === "owner" && (
                          <Button
                            size="small"
                            onClick={() => performGroupAction("set-role", {
                              user_id: member.user_id,
                              role: member.role === "admin" ? "member" : "admin"
                            })}
                            disabled={groupActionBusy || groupPhotoBusy}
                          >
                            {member.role === "admin" ? "Remove admin" : "Make admin"}
                          </Button>
                        )}
                        <Button
                          size="small"
                          color="error"
                          onClick={() => performGroupAction("remove-member", { user_id: member.user_id })}
                          disabled={groupActionBusy || groupPhotoBusy}
                        >
                          Remove
                        </Button>
                      </Stack>
                    )}
                  </ListItemButton>
                );
              })}
            </List>
            {canManageGroup && (
              <>
                <Divider />
                <Typography variant="subtitle2">Add a member</Typography>
                <Stack direction="row" spacing={1}>
                  <TextField
                    label="Username"
                    value={groupUsername}
                    onChange={(event) => setGroupUsername(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter") {
                        event.preventDefault();
                        addGroupMember();
                      }
                    }}
                    fullWidth
                    size="small"
                    disabled={groupActionBusy || groupPhotoBusy}
                  />
                  <Button variant="outlined" onClick={addGroupMember} disabled={groupActionBusy || groupPhotoBusy || !groupUsername.trim()}>
                    Add
                  </Button>
                </Stack>
              </>
            )}
            <Divider />
            <Button color="error" variant="outlined" onClick={() => performGroupAction("leave")} disabled={groupActionBusy || groupPhotoBusy}>
              Leave group
            </Button>
          </Stack>
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setGroupInfoOpen(false)} disabled={groupActionBusy || groupPhotoBusy}>Close</Button>
        </DialogActions>
      </Dialog>

      <NewMessageDialog
        open={newMessageOpen}
        onClose={() => setNewMessageOpen(false)}
        onStart={startConversation}
      />
      <NewGroupDialog
        open={newGroupOpen}
        onClose={() => setNewGroupOpen(false)}
        onCreate={createGroup}
        currentUser={profile}
        userBlocks={userBlocks}
      />

      <Dialog
        open={settingsOpen}
        onClose={() => setSettingsOpen(false)}
        fullWidth
        maxWidth="xs"
      >
        <DialogTitle>Settings</DialogTitle>
        <DialogContent>
          <Stack spacing={1.25} sx={{ pt: 1 }}>
            {settingsError && <Alert severity="warning">{settingsError}</Alert>}
            <FormControlLabel
              control={
                <Switch
                  checked={showOwnTypingIndicator}
                  onChange={(event) => {
                    const nextValue = event.target.checked;
                    setShowOwnTypingIndicator(nextValue);
                    try {
                      window.localStorage.setItem("mui-messages-show-own-typing", String(nextValue));
                    } catch {
                      // The display preference still applies for this session.
                    }
                  }}
                />
              }
              label="Show my typing indicator"
            />
            <Typography variant="body2" color="text.secondary">
              Display the typing animation beside your own avatar while you write a message.
            </Typography>
            <FormControlLabel
              control={
                <Switch
                  checked={hideOnlineStatus}
                  disabled={!settingsLoaded || settingsSaving}
                  onChange={(event) => updateHideOnlineStatus(event.target.checked)}
                />
              }
              label="Hide online status"
            />
            <Typography variant="body2" color="text.secondary">
              Other people won't see your online indicator or Online label. You can still see their statuses.
              Your typing activity may still be visible while you're actively typing.
            </Typography>
            <Divider sx={{ my: 1 }} />
            <Stack spacing={0.75}>
              <Typography variant="subtitle2">Account</Typography>
              <Typography variant="body2" color="text.secondary">
                Permanently delete your account and its profile information.
              </Typography>
              <Button
                color="error"
                variant="outlined"
                onClick={() => {
                  setSettingsOpen(false);
                  setDeleteAccountError("");
                  setDeleteAccountOpen(true);
                }}
              >
                Delete account
              </Button>
            </Stack>
          </Stack>
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setSettingsOpen(false)}>Close</Button>
        </DialogActions>
      </Dialog>

      <Menu
        anchorEl={blockMenuAnchor}
        open={Boolean(blockMenuAnchor)}
        onClose={() => setBlockMenuAnchor(null)}
      >
        {isGroupConversation && (
          <MenuItem onClick={() => { setBlockMenuAnchor(null); setGroupDialogError(""); setGroupInfoOpen(true); }}>
            Group information
          </MenuItem>
        )}
        <MenuItem
          onClick={() => {
            setBlockMenuAnchor(null);
            setModerationError("");
            setModerationSuccess("");
            setModerationDialogOpen(true);
          }}
        >
          Chat moderation
        </MenuItem>
        {!isGroupConversation && (
          <>
            <Divider />
            {blockedByMe ? (
              <MenuItem onClick={() => requestBlockAction("unblock")}>
                Unblock @{selectedConversation?.peer?.username || "user"}
              </MenuItem>
            ) : (
              <MenuItem onClick={() => requestBlockAction("block")}>
                {blockedByPeer ? "Block back @" : "Block @"}{selectedConversation?.peer?.username || "user"}
              </MenuItem>
            )}
          </>
        )}
      </Menu>

      <Dialog
        open={Boolean(blockDialogTarget)}
        onClose={() => {
          if (!blockBusy) setBlockDialogTarget(null);
        }}
        fullWidth
        maxWidth="xs"
      >
        <DialogTitle>
          {blockDialogTarget?.action === "block" ? "Block this person?" : "Unblock this person?"}
        </DialogTitle>
        <DialogContent>
          <Typography color="text.secondary">
            {blockDialogTarget?.action === "block"
              ? "You and @" + (blockDialogTarget?.peer?.username || "this person") + " won't be able to send each other new messages. Your existing conversation will remain available."
              : "You can message @" + (blockDialogTarget?.peer?.username || "this person") + " again unless they have also blocked you."}
          </Typography>
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setBlockDialogTarget(null)} disabled={blockBusy}>
            Cancel
          </Button>
          <Button
            onClick={confirmBlockAction}
            color={blockDialogTarget?.action === "block" ? "error" : "primary"}
            variant="contained"
            disabled={blockBusy}
          >
            {blockBusy
              ? "Please wait…"
              : blockDialogTarget?.action === "block" ? "Block" : "Unblock"}
          </Button>
        </DialogActions>
      </Dialog>

      <Dialog
        open={moderationDialogOpen}
        onClose={() => {
          if (!moderationBusy) setModerationDialogOpen(false);
        }}
        fullWidth
        maxWidth="xs"
      >
        <DialogTitle>Chat moderation</DialogTitle>
        <DialogContent>
          <Stack spacing={1.5} sx={{ pt: 1 }}>
            {moderationError && <Alert severity="error">{moderationError}</Alert>}
            {moderationSuccess && <Alert severity="success">{moderationSuccess}</Alert>}
            {selectedConversation?.moderation_mode === "unrestricted" ? (
              <>
                <Alert severity="warning">
                  AI moderation is off for messages, edits, and photos in this conversation. Any active member can turn it back on at any time.
                </Alert>
                <Button
                  variant="contained"
                  onClick={() => updateConversationModeration("set-protected")}
                  disabled={moderationBusy}
                >
                  {moderationBusy ? "Please wait…" : "Turn AI moderation back on"}
                </Button>
              </>
            ) : selectedConversation?.unrestricted_requested_by === profile.id ? (
              <>
                <Alert severity="info">
                  {isGroupConversation
                    ? "Your request is waiting for the other active group members. The group remains Protected until everyone accepts."
                    : "Your request to turn off AI moderation is waiting for @" + (selectedPeer?.username || "the other participant") + " to approve it. The chat remains Protected until they agree."}
                </Alert>
                <Button
                  variant="outlined"
                  onClick={() => updateConversationModeration("cancel-unrestricted")}
                  disabled={moderationBusy}
                >
                  {moderationBusy ? "Please wait…" : "Cancel request"}
                </Button>
              </>
            ) : selectedConversation?.unrestricted_requested_by ? (
              <>
                <Alert severity="warning">
                  {isGroupConversation
                    ? "A group member requested to turn off AI moderation. The group stays Protected until every active member accepts."
                    : "@" + (selectedPeer?.username || "The other participant") + " requested to turn off AI moderation. The chat stays Protected unless you accept."}
                </Alert>
                <Button
                  variant="contained"
                  onClick={() => updateConversationModeration("accept-unrestricted")}
                  disabled={moderationBusy || conversationUnavailable || (
                    isGroupConversation &&
                    acceptedGroupConsentKey === (selectedConversation.id + ":" + selectedConversation.unrestricted_requested_by)
                  )}
                >
                  {moderationBusy
                    ? "Please wait…"
                    : isGroupConversation
                      ? acceptedGroupConsentKey === (selectedConversation.id + ":" + selectedConversation.unrestricted_requested_by)
                        ? "Agreement saved"
                        : "Agree to request"
                      : "Accept and turn off moderation"}
                </Button>
                <Button
                  onClick={() => updateConversationModeration("decline-unrestricted")}
                  disabled={moderationBusy}
                >
                  Decline request
                </Button>
              </>
            ) : (
              <>
                <Alert severity="info">
                  AI moderation is on. Messages, edits, and photos are checked before they are sent. Protected mode is the default for every conversation.
                </Alert>
                <Typography variant="body2" color="text.secondary">
                  {isGroupConversation
                    ? "Every active group member must agree before AI moderation can be turned off. The group stays Protected until everyone accepts."
                    : "Both participants must agree before AI moderation can be turned off. The other person will receive a request, and the conversation will stay Protected until they accept."}
                </Typography>
                <Button
                  variant="outlined"
                  onClick={() => updateConversationModeration("request-unrestricted")}
                  disabled={moderationBusy || conversationUnavailable}
                >
                  {moderationBusy ? "Please wait…" : "Request unrestricted chat"}
                </Button>
                {conversationUnavailable && (
                  <Typography variant="caption" color="text.secondary">
                    Unrestricted mode can't be requested while messaging is unavailable in this conversation.
                  </Typography>
                )}
              </>
            )}
          </Stack>
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setModerationDialogOpen(false)} disabled={moderationBusy}>Close</Button>
        </DialogActions>
      </Dialog>

      <Menu
        anchorEl={messageMenuAnchor}
        open={Boolean(messageMenuAnchor)}
        onClose={closeMessageMenu}
      >
        <>
          {!conversationUnavailable && (
            <MenuItem onClick={beginEditingMessage}>
              <EditOutlinedIcon fontSize="small" sx={{ mr: 1.5 }} />
              Edit
            </MenuItem>
          )}
          <MenuItem
            onClick={() => {
              setMessageMenuAnchor(null);
              setMessageToDelete(messageActionTarget);
            }}
            sx={{ color: "error.main" }}
          >
            <DeleteIcon fontSize="small" sx={{ mr: 1.5 }} />
            Delete
          </MenuItem>
        </>
      </Menu>

      <Dialog
        open={Boolean(editingMessage)}
        onClose={() => {
          if (!editBusy) {
            setEditingMessage(null);
            setEditBody("");
          }
        }}
        fullWidth
        maxWidth="sm"
      >
        <Box component="form" onSubmit={saveEditedMessage}>
          <DialogTitle>Edit message</DialogTitle>
          <DialogContent>
            <TextField
              autoFocus
              fullWidth
              multiline
              minRows={2}
              maxRows={8}
              value={editBody}
              onChange={(event) => setEditBody(event.target.value)}
              inputProps={{ maxLength: 4000 }}
              sx={{ mt: 1 }}
            />
          </DialogContent>
          <DialogActions>
            <Button
              onClick={() => {
                setEditingMessage(null);
                setEditBody("");
              }}
              disabled={editBusy}
            >
              Cancel
            </Button>
            <Button type="submit" variant="contained" disabled={editBusy || !editBody.trim()}>
              {editBusy ? "Saving…" : "Save"}
            </Button>
          </DialogActions>
        </Box>
      </Dialog>

      <Dialog
        open={Boolean(messageToDelete)}
        onClose={() => {
          if (!deleteBusy) setMessageToDelete(null);
        }}
        fullWidth
        maxWidth="xs"
      >
        <DialogTitle>Delete message?</DialogTitle>
        <DialogContent>
          <Typography color="text.secondary">
            This message will be removed from the conversation for everyone.
          </Typography>
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setMessageToDelete(null)} disabled={deleteBusy}>
            Cancel
          </Button>
          <Button onClick={confirmDeleteMessage} color="error" variant="contained" disabled={deleteBusy}>
            {deleteBusy ? "Deleting…" : "Delete"}
          </Button>
        </DialogActions>
      </Dialog>
    </Box>
  );
}

export default function App() {
  const [colorMode, setColorMode] = useState(() => {
    try {
      return window.localStorage.getItem("mui-messages-color-mode") === "dark" ? "dark" : "light";
    } catch {
      return "light";
    }
  });
  const theme = useMemo(() => createTheme({ palette: { mode: colorMode } }), [colorMode]);
  const toggleColorMode = useCallback(() => {
    setColorMode((current) => current === "light" ? "dark" : "light");
  }, []);
  const [session, setSession] = useState(null);
  const [realtimeReady, setRealtimeReady] = useState(false);
  const [profile, setProfile] = useState(null);
  const [initializing, setInitializing] = useState(true);
  const [profileLoading, setProfileLoading] = useState(true);
  const [profileError, setProfileError] = useState("");

  useEffect(() => {
    try {
      window.localStorage.setItem("mui-messages-color-mode", colorMode);
    } catch {
      // The selected mode still works for this session when storage is unavailable.
    }
    const themeColor = document.querySelector('meta[name="theme-color"]');
    if (themeColor) themeColor.setAttribute("content", colorMode === "dark" ? "#121212" : "#1976d2");
  }, [colorMode]);

  useEffect(() => {
    let active = true;
    if (!session?.access_token) {
      setRealtimeReady(false);
      return () => {
        active = false;
      };
    }

    setRealtimeReady(false);
    Promise.resolve(supabase.realtime.setAuth(session.access_token)).then(() => {
      if (active) setRealtimeReady(true);
    }).catch(() => {
      if (active) setRealtimeReady(false);
    });

    return () => {
      active = false;
    };
  }, [session?.access_token]);

  useEffect(() => {
    let active = true;
    const { data: authListener } = supabase.auth.onAuthStateChange((_event, nextSession) => {
      // Token refreshes keep the same user ID and must not send the whole app
      // back into profile-loading state. The profile effect below runs when
      // the signed-in user actually changes.
      setSession(nextSession);
    });

    supabase.auth.getSession().then(({ data, error }) => {
      if (!active) return;
      if (error) setProfileError(error.message);
      setSession(data.session);
      setInitializing(false);
    });

    return () => {
      active = false;
      authListener.subscription.unsubscribe();
    };
  }, []);

  useEffect(() => {
    let active = true;
    if (!session?.user?.id) {
      setProfile(null);
      setProfileLoading(false);
      return () => {
        active = false;
      };
    }

    setProfileLoading(true);
    setProfileError("");
    Promise.all([
      supabase.from("profiles").select("id, username, is_deleted").eq("id", session.user.id).single(),
      supabase.from("profile_details").select("id, display_name, bio, avatar_path").eq("id", session.user.id).single()
    ]).then(([identityResult, detailsResult]) => {
      if (!active) return;
      const error = identityResult.error || detailsResult.error;
      if (error) setProfileError(error.message);
      setProfile(
        identityResult.data && detailsResult.data && !identityResult.data.is_deleted
          ? { ...identityResult.data, ...detailsResult.data }
          : null
      );
      setProfileLoading(false);
    });

    return () => {
      active = false;
    };
  }, [session?.user?.id]);

  async function signOut() {
    const { error } = await supabase.auth.signOut();
    if (error) setProfileError(error.message);
  }

  let appContent;

  if (initializing || (session && (profileLoading || !realtimeReady))) {
    appContent = (
      <Box sx={{ minHeight: "100vh", display: "grid", placeItems: "center" }}>
        <CircularProgress />
      </Box>
    );
  } else if (!session) {
    appContent = <AuthScreen colorMode={colorMode} onToggleColorMode={toggleColorMode} />;
  } else if (!profile) {
    appContent = (
      <Box sx={{ minHeight: "100vh", display: "grid", placeItems: "center", p: 2 }}>
        <Stack spacing={2} sx={{ width: "100%", maxWidth: 440 }}>
          <Alert severity="error">
            {profileError || "Your profile could not be loaded. Please sign out and try again."}
          </Alert>
          <Button variant="contained" onClick={signOut}>Sign out</Button>
        </Stack>
      </Box>
    );
  } else {
    appContent = (
      <Messages
        profile={profile}
        onSignOut={signOut}
        onProfileUpdate={setProfile}
        colorMode={colorMode}
        onToggleColorMode={toggleColorMode}
      />
    );
  }

  return (
    <ThemeProvider theme={theme}>
      <CssBaseline />
      {appContent}
    </ThemeProvider>
  );
}
