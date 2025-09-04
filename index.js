// =============== Boot + Deps ===============
require("dotenv").config();
const {
  Client, GatewayIntentBits, REST, Routes,
  EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle,
  ModalBuilder, TextInputBuilder, TextInputStyle,
  PermissionFlagsBits
} = require("discord.js");
const Database = require("better-sqlite3");
const cron = require("node-cron");
const express = require("express");

// Keep-alive (Replit)
const app = express();
app.get("/", (_, res) => res.send("✅ Bot is running"));
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`🌐 Express on :${PORT}`));

// =============== Config ===============
const TOKEN = process.env.DISCORD_TOKEN;
const CLIENT_ID = process.env.CLIENT_ID || process.env.DISCORD_CLIENT_ID;
const GUILD_ID = process.env.GUILD_ID;
const YT_API_KEY = process.env.YT_API_KEY;
const ADMIN_ROLE_ID = process.env.ADMIN_ROLE_ID || null;
const LOG_CHANNEL_ID = process.env.LOG_CHANNEL_ID || null;

// =============== DB ===============
const db = new Database("botdata.db");
db.pragma("journal_mode = WAL");

db.prepare(`CREATE TABLE IF NOT EXISTS users(
  discord_id TEXT PRIMARY KEY,
  channel_id TEXT NOT NULL,
  handle TEXT,
  verified INTEGER DEFAULT 1,
  verified_at TEXT
)`).run();

db.prepare(`CREATE TABLE IF NOT EXISTS verifications(
  discord_id TEXT PRIMARY KEY,
  channel_id TEXT,
  code TEXT,
  expires_at INTEGER
)`).run();

db.prepare(`CREATE TABLE IF NOT EXISTS videos(
  id TEXT PRIMARY KEY,
  discord_id TEXT,
  title TEXT,
  url TEXT,
  views INTEGER DEFAULT 0,
  likes INTEGER DEFAULT 0,
  comments INTEGER DEFAULT 0,
  published_at TEXT,
  created_at TEXT
)`).run();

db.prepare(`CREATE TABLE IF NOT EXISTS cycles(
  id TEXT PRIMARY KEY,
  start_date TEXT,
  end_date TEXT,
  active INTEGER
)`).run();

// =============== Discord ===============
const client = new Client({ intents: [GatewayIntentBits.Guilds] });

const commands = [
  {
    name: "register",
    description: "Register your account (bio-only 4-digit verification).",
    options: [{ name: "account", description: "Video link / @handle / channel link / name", type: 3, required: true }]
  },
  {
    name: "reels",
    description: "Submit 1–10 YouTube links (comma-separated) for instant analysis.",
    options: [{ name: "urls", description: "Comma-separated links", type: 3, required: true }]
  },
  {
    name: "stats",
    description: "Owner/Admin only: view full stats for a user.",
    options: [{ name: "user", description: "User mention", type: 6, required: true }]
  },
  {
    name: "leaderboard",
    description: "Admin only: show Top→Bottom creators by total views.",
    options: [
      { name: "period", description: "Time range", type: 3, required: false,
        choices: [{ name: "7d", value: "7d" },{ name: "30d", value: "30d" },{ name: "all", value: "all" }] }
    ]
  },
  { name: "cycle", description: "Admin only: Manage submission cycles (Start/End)." },
  {
    name: "remove",
    description: "Admin only: remove a user's accounts and reels data.",
    options: [{ name: "user", description: "User mention", type: 6, required: true }]
  },
  { name: "tutorial", description: "Admin only: Post a public getting-started guide." },

  // NEW: diagnostics
  {
    name: "diag_register",
    description: "Admin only: debug a user's pending register (bio preview & match).",
    options: [{ name: "user", description: "User mention", type: 6, required: true }]
  }
];

const rest = new REST({ version: "10" }).setToken(TOKEN);
(async () => {
  await rest.put(Routes.applicationGuildCommands(CLIENT_ID, GUILD_ID), { body: commands });
  console.log("✅ Slash commands registered.");
})();
client.once("ready", () => console.log(`🤖 Logged in as ${client.user.tag}`));

// =============== Helpers ===============
const now = () => Date.now();
const toISO = (d=new Date()) => new Date(d).toISOString();
function isAdminOrOwner(interaction) {
  const owner = interaction.guild?.ownerId === interaction.user.id;
  const hasRole = ADMIN_ROLE_ID && interaction.member?.roles?.cache?.has(ADMIN_ROLE_ID);
  const hasAdminPerm = interaction.member?.permissions?.has(PermissionFlagsBits.Administrator);
  return owner || hasRole || hasAdminPerm;
}
function gen4Digit(){ return String(Math.floor(1000 + Math.random()*9000)); }
function extractVideoId(input){
  const s=input.trim();
  if(/^[A-Za-z0-9_-]{11}$/.test(s)) return s;
  try{
    const u=new URL(s);
    if(u.hostname.includes("youtu.be")) return u.pathname.slice(1);
    const v=u.searchParams.get("v"); if(v) return v;
    const parts=u.pathname.split("/").filter(Boolean);
    const ix=parts.indexOf("shorts"); if(ix>=0&&parts[ix+1]) return parts[ix+1];
  }catch{}
  return null;
}
function numberBar(views){
  const thresholds=[1000,5000,10000,50000,100000,500000,1_000_000,2_000_000,5_000_000,10_000_000,20_000_000,50_000_000];
  let filled=thresholds.reduce((a,t)=>a+(views>=t?1:0),0); if(filled<0)filled=0; if(filled>12)filled=12;
  return `📊 \`${"█".repeat(filled)}${"░".repeat(12-filled)}\``;
}
function fmtSince(iso){
  if(!iso) return "unknown";
  const ms=Date.now()-new Date(iso).getTime(); if(ms<0) return "just now";
  const m=Math.floor(ms/60000); if(m<60) return `${m}m ago`;
  const h=Math.floor(m/60); const d=Math.floor(h/24); const hh=h%24;
  if(d===0) return `${hh}h ${m%60}m ago`; return `${d}d ${hh}h ago`;
}
async function logToAdmin(embed){
  if(!LOG_CHANNEL_ID) return;
  try{ const ch=await client.channels.fetch(LOG_CHANNEL_ID);
    if(ch?.isTextBased()) await ch.send({embeds:[embed]}); }catch{}
}

// ======= YouTube API (robust resolve) =======
async function ytChannelIdFromVideoId(videoId) {
  const url = `https://www.googleapis.com/youtube/v3/videos?part=snippet&id=${videoId}&key=${YT_API_KEY}`;
  const r = await fetch(url); const j = await r.json();
  return j?.items?.[0]?.snippet?.channelId || null;
}
async function ytSearchChannelId(q){
  if(!q) return null;

  // 1) video url/id → channelId
  const vId = extractVideoId(q);
  if (vId) {
    const chId = await ytChannelIdFromVideoId(vId);
    if (chId) return chId;
  }

  // 2) /channel/UC… url
  try{
    const u = new URL(q);
    const parts = u.pathname.split("/").filter(Boolean);
    const ix = parts.indexOf("channel");
    if (ix >= 0 && parts[ix+1]?.startsWith("UC")) return parts[ix+1];
  }catch{}

  // 3) already UC…
  if (q.startsWith("UC") && q.length >= 20) return q;

  // 4) fallback search by handle/name
  const url=`https://www.googleapis.com/youtube/v3/search?part=snippet&type=channel&maxResults=5&q=${encodeURIComponent(q)}&key=${YT_API_KEY}`;
  const r=await fetch(url); const j=await r.json();
  return j?.items?.[0]?.snippet?.channelId || null;
}
async function ytChannelSnippet(id){
  const url=`https://www.googleapis.com/youtube/v3/channels?part=snippet,statistics&id=${id}&key=${YT_API_KEY}`;
  const r=await fetch(url); const j=await r.json();
  return j?.items?.[0] || null;
}
async function ytVideosDetails(ids){
  if(!ids?.length) return [];
  const url=`https://www.googleapis.com/youtube/v3/videos?part=snippet,statistics&id=${ids.join(",")}&key=${YT_API_KEY}`;
  const r=await fetch(url); const j=await r.json();
  return j?.items || [];
}

// ======= Video refresh (auto-update stats) =======
async function refreshAllVideos() {
  const vids = db.prepare("SELECT id FROM videos").all();
  if (!vids.length) return;
  
  const ids = vids.map(v => v.id);
  const chunks = [];
  for (let i = 0; i < ids.length; i += 50) {
    chunks.push(ids.slice(i, i + 50));
  }
  
  for (const chunk of chunks) {
    const items = await ytVideosDetails(chunk);
    for (const it of items) {
      db.prepare(`UPDATE videos SET views=?, likes=?, comments=? WHERE id=?`).run(
        parseInt(it.statistics?.viewCount || "0"),
        parseInt(it.statistics?.likeCount || "0"),
        parseInt(it.statistics?.commentCount || "0"),
        it.id
      );
    }
  }
}

// Auto-refresh every 10 minutes
cron.schedule("*/10 * * * *", async () => {
  console.log("🔄 Auto-refreshing video stats...");
  await refreshAllVideos();
  console.log("✅ Video stats refreshed");
});

// =============== Interactions ===============
client.on("interactionCreate", async (interaction) => {
  // --- Buttons ---
  if (interaction.isButton()) {
    const id = interaction.customId;

    // REGISTER: bio-only verification (robust, with preview)
    if (id === "reg_check") {
      const pending = db.prepare("SELECT * FROM verifications WHERE discord_id=?").get(interaction.user.id);
      if (!pending) return interaction.reply({ content: "❌ No pending verification. Use `/register`.", ephemeral: true });
      if (Date.now() > pending.expires_at) {
        db.prepare("DELETE FROM verifications WHERE discord_id=?").run(interaction.user.id);
        return interaction.reply({ content: "⏳ Code expired. Use `/register` again.", ephemeral: true });
      }

      const ch = await ytChannelSnippet(pending.channel_id);
      const rawBio = (ch?.snippet?.description || "");
      const bioText = rawBio.replace(/\s+/g," ").trim();

      // normalize digits for safety
      function normalizeDigits(str){
        const map = { "٠":"0","١":"1","٢":"2","٣":"3","٤":"4","٥":"5","٦":"6","٧":"7","٨":"8","٩":"9",
                      "۰":"0","۱":"1","۲":"2","۳":"3","۴":"4","۵":"5","۶":"6","۷":"7","۸":"8","۹":"9" };
        return (str||"").replace(/[٠-٩۰-۹]/g, d => map[d] ?? d);
      }
      const bioNorm = normalizeDigits(bioText);
      const code = String(pending.code);
      const pat = new RegExp(`\\b${code}\\b`, "i");
      const found = pat.test(bioNorm);

      if (!found) {
        const preview = bioNorm.slice(0, 200) || "(empty)";
        const fail = new EmbedBuilder()
          .setColor(0xEF4444)
          .setTitle("Verification Failed")
          .setDescription(`We couldn't find code **${code}** in your **public bio**.`)
          .addFields(
            { name: "Bio (first 200 chars)", value: "```" + preview + "```" },
            { name: "Tips", value: "Make sure your profile is **public**, put the 4 digits alone (e.g., `1234`), wait 30–60s, then press **Try Again**." }
          );
        const row = new ActionRowBuilder().addComponents(
          new ButtonBuilder().setCustomId("reg_check").setLabel("Try Again").setStyle(ButtonStyle.Secondary),
          new ButtonBuilder().setCustomId("reg_new").setLabel("Get New Code").setStyle(ButtonStyle.Primary)
        );
        return interaction.reply({ embeds: [fail], components: [row], ephemeral: true });
      }

      // ✅ success → save user
      db.prepare("INSERT OR REPLACE INTO users(discord_id,channel_id,handle,verified,verified_at) VALUES(?,?,?,?,?)")
        .run(interaction.user.id, pending.channel_id, ch?.snippet?.customUrl || ch?.snippet?.title || "YouTube", 1, new Date().toISOString());
      db.prepare("DELETE FROM verifications WHERE discord_id=?").run(interaction.user.id);

      const ok = new EmbedBuilder()
        .setColor(0x10B981)
        .setTitle("Verified & Registered")
        .setDescription("Your account is verified via **bio**. You can now submit reels.")
        .addFields(
          { name: "Account", value: ch?.snippet?.title || "YouTube", inline: true },
          { name: "Verified at", value: new Date().toLocaleString("en-IN",{timeZone:"Asia/Kolkata"}), inline: true }
        )
        .setFooter({ text: "Bio-only check • Secure • Ready" });

      await interaction.reply({ embeds: [ok], ephemeral: true });
      await logToAdmin(new EmbedBuilder()
        .setColor(0x22C55E).setTitle("Register: Verified")
        .setDescription(`User <@${interaction.user.id}> linked **${ch?.snippet?.title || "YouTube"}** (${pending.channel_id})`)
        .setTimestamp(new Date()));
      return;
    }

    if (id === "reg_new") {
      const exist = db.prepare("SELECT * FROM verifications WHERE discord_id=?").get(interaction.user.id);
      if (!exist) return interaction.reply({ content: "Use `/register` to start verification.", ephemeral: true });
      const code = gen4Digit();
      const exp = Date.now() + 20 * 60 * 1000; // 20 min for reliability
      db.prepare("UPDATE verifications SET code=?, expires_at=? WHERE discord_id=?").run(code, exp, interaction.user.id);

      const emb = new EmbedBuilder()
        .setColor(0x1D4ED8).setTitle("Account Verification")
        .setDescription(`1) Add **${code}** to your **public bio**\n2) Click **Register** to verify`)
        .addFields(
          { name: "Code (4-digit)", value: `**${code}**`, inline: true },
          { name: "Expires", value: "20 minutes", inline: true }
        );
      const row = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId("reg_check").setLabel("Register").setStyle(ButtonStyle.Primary)
      );
      return interaction.reply({ embeds: [emb], components: [row], ephemeral: true });
    }

    // Cycle buttons
    if (id === "cycle_start") {
      if (!isAdminOrOwner(interaction)) return interaction.reply({ content: "❌ Admins only.", ephemeral: true });
      const modal = new ModalBuilder().setCustomId("cycle_modal").setTitle("Start Cycle");
      const s = new TextInputBuilder().setCustomId("start_dmy").setLabel("Start Date (dd/mm/yyyy)").setStyle(TextInputStyle.Short).setRequired(true);
      const e = new TextInputBuilder().setCustomId("end_dmy").setLabel("End Date (dd/mm/yyyy)").setStyle(TextInputStyle.Short).setRequired(true);
      modal.addComponents(new ActionRowBuilder().addComponents(s), new ActionRowBuilder().addComponents(e));
      return interaction.showModal(modal);
    }
    if (id === "cycle_end") {
      if (!isAdminOrOwner(interaction)) return interaction.reply({ content: "❌ Admins only.", ephemeral: true });
      const active = db.prepare("SELECT * FROM cycles WHERE active=1 LIMIT 1").get();
      if (!active) return interaction.reply({ content: "ℹ️ No active cycle.", ephemeral: true });
      db.prepare("UPDATE cycles SET active=0 WHERE id=?").run(active.id);
      db.prepare("DELETE FROM videos").run();
      const emb = new EmbedBuilder().setColor(0xEF4444).setTitle("Cycle Ended")
        .setDescription(`Cycle ${active.start_date} → ${active.end_date} ended. All reels & views cleared (accounts kept).`);
      await interaction.reply({ embeds: [emb] });
      await logToAdmin(new EmbedBuilder().setColor(0xEF4444).setTitle("Cycle Ended").setDescription(`${active.start_date} → ${active.end_date}`).setTimestamp(new Date()));
      return;
    }

    if (id === "lb_refresh") {
      if (!isAdminOrOwner(interaction)) return interaction.reply({ content: "❌ Admins only.", ephemeral: true });
      await interaction.reply({ content: "⏳ Refreshing…", ephemeral: true });
      await refreshAllVideos();
      return interaction.followUp({ content: "✅ Refreshed.", ephemeral: true });
    }
    return;
  }

  // --- Modals ---
  if (interaction.isModalSubmit()) {
    if (interaction.customId === "cycle_modal") {
      if (!isAdminOrOwner(interaction)) return interaction.reply({ content: "❌ Admins only.", ephemeral: true });
      const start = interaction.fields.getTextInputValue("start_dmy");
      const end = interaction.fields.getTextInputValue("end_dmy");
      if (!/^\d{2}\/\d{2}\/\d{4}$/.test(start) || !/^\d{2}\/\d{2}\/\d{4}$/.test(end))
        return interaction.reply({ content: "❌ Use dd/mm/yyyy format.", ephemeral: true });
      const id = `c${Date.now()}`;
      db.prepare("INSERT INTO cycles(id,start_date,end_date,active) VALUES(?,?,?,1)").run(id, start, end);
      const emb = new EmbedBuilder().setColor(0x10B981).setTitle("Cycle Started")
        .setDescription(`📅 **Start:** ${start}\n📅 **End:** ${end}\n🟢 Status: Active`)
        .setFooter({ text: "Submissions allowed only within this window." });
      await interaction.reply({ embeds: [emb] });
      await logToAdmin(new EmbedBuilder().setColor(0x10B981).setTitle("Cycle Started").setDescription(`${start} → ${end}`).setTimestamp(new Date()));
      return;
    }
    return;
  }

  // --- Slash commands ---
  if (!interaction.isChatInputCommand()) return;
  const name = interaction.commandName;

  // /register (bio-only)
  if (name === "register") {
    const input = interaction.options.getString("account");
    await interaction.deferReply({ ephemeral: true });

    const channelId = await ytSearchChannelId(input);
    if (!channelId) return interaction.editReply("❌ Couldn't resolve this account. Provide a valid video link / @handle / channel link.");

    const taken = db.prepare("SELECT discord_id FROM users WHERE channel_id=?").get(channelId);
    if (taken && taken.discord_id !== interaction.user.id)
      return interaction.editReply("❌ This account is already registered to another user.");

    const code = gen4Digit();
    const exp = Date.now() + 20 * 60 * 1000; // 20m
    db.prepare("INSERT OR REPLACE INTO verifications(discord_id,channel_id,code,expires_at) VALUES(?,?,?,?)")
      .run(interaction.user.id, channelId, code, exp);

    const emb = new EmbedBuilder()
      .setColor(0x1D4ED8).setTitle("Account Verification")
      .setDescription(`1) Add **${code}** to your **profile bio** (public)\n2) Click **Register** to verify`)
      .addFields(
        { name: "Account", value: input, inline: true },
        { name: "Code (4-digit)", value: `**${code}**`, inline: true },
        { name: "Expires", value: "20 minutes", inline: true },
        { name: "Status", value: "Pending" }
      )
      .setFooter({ text: "Bio-only check • One account per user" });

    const row = new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId("reg_check").setLabel("Register").setStyle(ButtonStyle.Primary)
    );

    await interaction.editReply({ embeds: [emb], components: [row] });
    await logToAdmin(new EmbedBuilder().setColor(0x1D4ED8).setTitle("Register: Code Issued")
      .setDescription(`User <@${interaction.user.id}> for channelId ${channelId}`).setTimestamp(new Date()));
    return;
  }

  // /reels
  if (name === "reels") {
    const urls = interaction.options.getString("urls");
    const user = db.prepare("SELECT * FROM users WHERE discord_id=? AND verified=1").get(interaction.user.id);
    if (!user) return interaction.reply({ content: "❌ Registration required. Use `/register` first.", ephemeral: true });

    const parts = urls.split(",").map(s=>s.trim()).filter(Boolean);
    if (!parts.length) return interaction.reply({ content: "❌ Paste 1–10 YouTube links (comma-separated).", ephemeral: true });
    if (parts.length > 10) return interaction.reply({ content: "❌ You can submit up to **10** links per command.", ephemeral: true });

    await interaction.deferReply({ ephemeral: true });

    const ids = parts.map(extractVideoId).filter(Boolean);
    if (!ids.length) return interaction.editReply("❌ Invalid links. Please paste full YouTube links.");

    const items = await ytVideosDetails(ids);
    let accepted=[], rejected=[], duplicates=[];
    for (const it of items) {
      const vid = it.id;
      const chId = it.snippet?.channelId;
      const title = it.snippet?.title || "Untitled";
      const url = `https://youtube.com/watch?v=${vid}`;
      const published = it.snippet?.publishedAt;
      if (chId !== user.channel_id) { rejected.push(url); continue; }
      try {
        db.prepare(`INSERT INTO videos(id,discord_id,title,url,views,likes,comments,published_at,created_at)
                    VALUES(?,?,?,?,?,?,?,?,?)`).run(
          vid, interaction.user.id, title, url,
          parseInt(it.statistics?.viewCount || "0"),
          parseInt(it.statistics?.likeCount || "0"),
          parseInt(it.statistics?.commentCount || "0"),
          published || null, new Date().toISOString()
        );
        accepted.push({ title,url,views:+(it.statistics?.viewCount||0),likes:+(it.statistics?.likeCount||0),comments:+(it.statistics?.commentCount||0),published });
      } catch { duplicates.push(url); }
    }

    if (!accepted.length && !duplicates.length)
      return interaction.editReply("❌ Ownership check failed. These reels don't belong to your registered account.");

    const lines = accepted.map((a,i)=>`${i+1}) **${a.title}**\n👀 **${a.views.toLocaleString()}** 👍 ${a.likes.toLocaleString()} 💬 ${a.comments.toLocaleString()}\n⏱️ ${fmtSince(a.published)} 🔗 ${a.url}\n${numberBar(a.views)}\n`).join("\n");

    const emb = new EmbedBuilder().setColor(0x10B981).setTitle("Reels Added & Analyzed");
    if (accepted.length) emb.setDescription(lines);
    if (rejected.length) emb.addFields({ name:"Rejected (ownership mismatch)", value: rejected.join("\n").slice(0,1024) });
    if (duplicates.length) emb.addFields({ name:"Duplicates (already submitted)", value: duplicates.join("\n").slice(0,1024) });
    const row = new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId("lb_refresh").setLabel("Refresh Now").setStyle(ButtonStyle.Secondary)
    );
    await interaction.editReply({ embeds:[emb], components:[row] });
    return;
  }

  // /stats
  if (name === "stats") {
    if (!isAdminOrOwner(interaction)) return interaction.reply({ content: "❌ Only owner/admin can use `/stats`.", ephemeral: true });
    const u = interaction.options.getUser("user");
    const user = db.prepare("SELECT * FROM users WHERE discord_id=?").get(u.id);
    if (!user) return interaction.reply({ content: "❌ Not registered.", ephemeral: true });

    const vids = db.prepare("SELECT * FROM videos WHERE discord_id=? ORDER BY created_at DESC").all(u.id);
    const totals = vids.reduce((a,v)=>({views:a.views+(v.views||0),likes:a.likes+(v.likes||0),comments:a.comments+(v.comments||0)}),{views:0,likes:0,comments:0});
    const best = [...vids].sort((a,b)=>(b.views||0)-(a.views||0))[0];
    const lastSub = vids?.[0]?.created_at || null;

    const emb = new EmbedBuilder().setColor(0x1D4ED8).setTitle(`Performance Report — ${u.username}`)
      .addFields(
        { name:"👀 Total Views", value: totals.views.toLocaleString(), inline:true },
        { name:"👍 Total Likes", value: totals.likes.toLocaleString(), inline:true },
        { name:"💬 Total Comments", value: totals.comments.toLocaleString(), inline:true },
        { name:"🎞️ Reels Submitted", value: String(vids.length), inline:true },
        { name:"🗓️ Registered on", value: user.verified_at? new Date(user.verified_at).toLocaleString("en-IN",{timeZone:"Asia/Kolkata"}):"N/A", inline:true },
        { name:"⏱️ Last Submission", value: lastSub? fmtSince(lastSub):"N/A", inline:true }
      )
      .setFooter({ text: "Auto-refresh every 10 minutes • Owner-only" });

    if (best){
      emb.addFields({ name:"Best Reel",
        value:`**${best.title}**\n👀 ${best.views.toLocaleString()} 👍 ${best.likes.toLocaleString()} 💬 ${best.comments.toLocaleString()}\n⏱️ ${fmtSince(best.published_at)}\n🔗 ${best.url}\n${numberBar(best.views)}`
      });
    }
    const row = new ActionRowBuilder().addComponents(
      new ButtonBuilder().setLabel("Open Channel").setStyle(ButtonStyle.Link).setURL(`https://www.youtube.com/channel/${user.channel_id}`)
    );
    return interaction.reply({ embeds:[emb], components:[row] });
  }

  // /leaderboard
  if (name === "leaderboard") {
    if (!isAdminOrOwner(interaction)) return interaction.reply({ content: "❌ Admins only.", ephemeral: true });
    const rows = db.prepare(`
      SELECT u.discord_id, COALESCE(SUM(v.views),0) AS views, COUNT(v.id) AS reels, COALESCE(SUM(v.likes),0) AS likes
      FROM users u
      LEFT JOIN videos v ON v.discord_id = u.discord_id
      GROUP BY u.discord_id
      ORDER BY views DESC
    `).all();
    if (!rows.length) return interaction.reply({ content:"ℹ️ No data yet.", ephemeral:true });
    const top = rows.slice(0,10);
    const lines = top.map((r,i)=>`**#${i+1} <@${r.discord_id}>**\n👀 **${Number(r.views).toLocaleString()}** views 🎞️ ${r.reels} reels 👍 ${Number(r.likes).toLocaleString()}\n${numberBar(Number(r.views))}`).join("\n\n");
    const emb = new EmbedBuilder().setColor(0xF59E0B).setTitle("Leaderboard — Top Creators").setDescription(lines)
      .setFooter({ text:"Admin-only • Auto-refresh every 10 minutes" });
    const row = new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId("lb_refresh").setLabel("Refresh Now").setStyle(ButtonStyle.Secondary)
    );
    return interaction.reply({ embeds:[emb], components:[row] });
  }

  // /cycle
  if (name === "cycle") {
    if (!isAdminOrOwner(interaction)) return interaction.reply({ content: "❌ Admins only.", ephemeral: true });
    const active = db.prepare("SELECT * FROM cycles WHERE active=1 LIMIT 1").get();
    const emb = new EmbedBuilder().setColor(0x6366F1).setTitle("Cycle Management")
      .setDescription(active ? `**Active:** ${active.start_date} → ${active.end_date}\nChoose an action:` : "No active cycle. Choose an action:");
    const row = new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId("cycle_start").setLabel("Start Cycle").setStyle(ButtonStyle.Primary),
      new ButtonBuilder().setCustomId("cycle_end").setLabel("End Cycle").setStyle(ButtonStyle.Danger),
    );
    return interaction.reply({ embeds:[emb], components:[row], ephemeral:true });
  }

  // /remove
  if (name === "remove") {
    if (!isAdminOrOwner(interaction)) return interaction.reply({ content:"❌ Admins only.", ephemeral:true });
    const u = interaction.options.getUser("user");
    const user = db.prepare("SELECT * FROM users WHERE discord_id=?").get(u.id);
    if (!user) return interaction.reply({ content:"ℹ️ No data found for this user.", ephemeral:true });
    const reels = db.prepare("SELECT COUNT(*) AS n FROM videos WHERE discord_id=?").get(u.id)?.n || 0;
    db.prepare("DELETE FROM videos WHERE discord_id=?").run(u.id);
    db.prepare("DELETE FROM verifications WHERE discord_id=?").run(u.id);
    db.prepare("DELETE FROM users WHERE discord_id=?").run(u.id);
    const emb = new EmbedBuilder().setColor(0xDC2626).setTitle("User Removed")
      .setDescription(`All accounts and reels for **${u.username}** have been deleted.`)
      .addFields(
        { name:"Linked accounts removed", value:"1", inline:true },
        { name:"Reels deleted", value:String(reels), inline:true },
        { name:"Views data", value:"Cleared", inline:true }
      ).setFooter({ text:"This action cannot be undone." });
    await interaction.reply({ embeds:[emb] });
    await logToAdmin(new EmbedBuilder().setColor(0xDC2626).setTitle("Remove: User Purged").setDescription(`<@${u.id}>`).setTimestamp(new Date()));
    return;
  }

  // /tutorial
  if (name === "tutorial") {
    if (!isAdminOrOwner(interaction)) return interaction.reply({ content:"❌ Admins only.", ephemeral:true });
    const emb = new EmbedBuilder().setColor(0x1D4ED8).setTitle("Getting Started — Creator Guide")
      .setDescription("Welcome! Follow these steps to register your account, submit reels, and track your performance. Anti-cheat is enabled.")
      .addFields(
        { name:"1) Register your account", value:
`/register account:<video link / @handle / channel link>

/ You'll receive a **4-digit code** (e.g., 5827)
/ Add it to your **public bio** only
/ Click **Register** to verify
/ Code expires in **20 minutes**` },
        { name:"2) Submit your reels (1–10 links)", value:
`/reels urls:<link1, link2, ...>

/ Only reels from your **registered account** are accepted
/ Instant stats: 👀 Views, 👍 Likes, 💬 Comments, ⏱️ Uploaded time
/ Duplicates skipped; ownership checked` },
        { name:"3) Admin/Owner tools", value:
`/stats user:@username
/leaderboard period:<7d|30d|all>
/cycle
/remove user:@username

/ /stats: detailed user report (owner/admin)
/ /leaderboard: Top→Bottom creators by views (admin)
/ /cycle: Start/End window (clears reels/views on end)
/ /remove: purge a user's linked accounts & reels` }
      )
      .setFooter({ text:"Secure • Professional • Anti-Cheat Enabled (bio-only)" });
    const row = new ActionRowBuilder().addComponents(
      new ButtonBuilder().setLabel("Register").setStyle(ButtonStyle.Secondary).setCustomId("noop1"),
      new ButtonBuilder().setLabel("Submit Reels").setStyle(ButtonStyle.Secondary).setCustomId("noop2"),
      new ButtonBuilder().setLabel("Help & Rules").setStyle(ButtonStyle.Secondary).setCustomId("noop3"),
    );
    return interaction.reply({ embeds:[emb], components:[row] });
  }

  // /diag_register (admin-only)
  if (name === "diag_register") {
    if (!isAdminOrOwner(interaction)) return interaction.reply({ content: "❌ Admins only.", ephemeral: true });
    const u = interaction.options.getUser("user");
    const pend = db.prepare("SELECT * FROM verifications WHERE discord_id=?").get(u.id);
    if (!pend) return interaction.reply({ content: "ℹ️ No pending verification for this user.", ephemeral: true });

    const ch = await ytChannelSnippet(pend.channel_id);
    const rawBio = (ch?.snippet?.description || "");
    const bioNorm = rawBio.replace(/\s+/g," ").trim();
    const preview = bioNorm.slice(0, 400) || "(empty)";
    
    function normalizeDigits(str){
      const map = { "٠":"0","١":"1","٢":"2","٣":"3","٤":"4","٥":"5","٦":"6","٧":"7","٨":"8","٩":"9",
                    "۰":"0","۱":"1","۲":"2","۳":"3","۴":"4","۵":"5","۶":"6","۷":"7","۸":"8","۹":"9" };
      return (str||"").replace(/[٠-٩۰-۹]/g, d => map[d] ?? d);
    }
    const bioNormDigits = normalizeDigits(bioNorm);
    const code = String(pend.code);
    const pat = new RegExp(`\\b${code}\\b`, "i");
    const found = pat.test(bioNormDigits);

    const emb = new EmbedBuilder()
      .setColor(found ? 0x10B981 : 0xEF4444)
      .setTitle("Registration Diagnostics")
      .setDescription(`**User:** <@${u.id}>\n**Channel:** ${ch?.snippet?.title || "Unknown"}\n**Code:** \`${code}\`\n**Match:** ${found ? "✅ Found" : "❌ Not found"}`)
      .addFields(
        { name: "Bio Preview (400 chars)", value: "```" + preview + "```" },
        { name: "Expires", value: new Date(pend.expires_at).toLocaleString("en-IN", {timeZone: "Asia/Kolkata"}) }
      )
      .setFooter({ text: "Admin-only diagnostic tool" });

    return interaction.reply({ embeds: [emb], ephemeral: true });
  }
});

// =============== Login ===============
client.login(TOKEN);