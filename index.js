require('dotenv').config({ quiet: true });
const fs = require('fs');
const http = require('http');
const path = require('path');
const {
  Client,
  GatewayIntentBits,
  Partials,
  Events,
  EmbedBuilder,
  AttachmentBuilder,
  MessageFlags,
} = require('discord.js');
const cron = require('node-cron');
const { deployCommands } = require('./deploy-commands');

// ====================== CONFIGURATION ======================
const CONFIG = {
  token: (process.env.TOKEN || process.env.DISCORD_BOT_TOKEN || '').trim().replace(/^["']|["']$/g, ''),
  guildId: process.env.GUILD_ID || process.env.DISCORD_GUILD_ID,
  channelId: process.env.CHANNEL_ID,
  diceChannelId: (process.env.DICE_CHANNEL_ID || '').trim(),
  artChannelId: (process.env.ART_CHANNEL_ID || '').trim(),
  bridgeSecret: (process.env.FOUNDRY_BRIDGE_SECRET || '').trim(),
  port: Number.parseInt(process.env.PORT || '3000', 10),
  pingRoleId: process.env.ROLE_ID || process.env.VISITOR_ROLE_ID || '',
  eventNameFilter: (process.env.EVENT_NAME_FILTER || '').trim(),
  timezone: process.env.TIMEZONE || 'Europe/Moscow',
  dayReminderHour: Number.parseInt(process.env.DAY_REMINDER_HOUR || '10', 10),
  dayReminderMinute: Number.parseInt(process.env.DAY_REMINDER_MINUTE || '0', 10),
  eventIntervalDays: Number.parseInt(process.env.EVENT_INTERVAL_DAYS || '14', 10),
  autoDeployCommands: (process.env.AUTO_DEPLOY_COMMANDS || 'true').toLowerCase() === 'true',
  embedColor: 0x2F3136,
};

/**
 * Loads reaction-role config from environment variables first,
 * falling back to local `reaction_roles_config.json` if present.
 */
function loadReactionRolesConfig() {
  const envMsgId = (process.env.ROLE_MESSAGE_ID || '').trim();
  const envVisitor = (process.env.VISITOR_ROLE_ID || '').trim();
  const envSpectator = (process.env.SPECTATOR_ROLE_ID || '').trim();

  if (envMsgId && (envVisitor || envSpectator)) {
    const map = {};
    if (envVisitor) {
      map['\u25aa\ufe0f'] = envVisitor; // ▪️
      map['\u25aa'] = envVisitor;       // ▪ (fallback without variation selector)
    }
    if (envSpectator) {
      map['\u25ab\ufe0f'] = envSpectator; // ▫️
      map['\u25ab'] = envSpectator;       // ▫
    }
    return { messageId: envMsgId, emojiToRole: map };
  }

  const cfgPath = path.join(__dirname, 'reaction_roles_config.json');
  if (fs.existsSync(cfgPath)) {
    try {
      const raw = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
      const map = {};
      for (const [emoji, roleId] of Object.entries(raw.emoji_to_role_id || {})) {
        map[emoji] = String(roleId);
        map[emoji.replace(/\ufe0f/g, '')] = String(roleId);
      }
      return { messageId: String(raw.message_id), emojiToRole: map };
    } catch (err) {
      console.error('[ReactionRoles] Failed to parse reaction_roles_config.json:', err);
    }
  }

  return { messageId: null, emojiToRole: {} };
}

const REACTION_ROLES = loadReactionRolesConfig();

// ====================== DISCORD CLIENT ======================
const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMembers,
    GatewayIntentBits.GuildScheduledEvents,
    GatewayIntentBits.GuildMessageReactions,
  ],
  partials: [
    Partials.GuildScheduledEvent,
    Partials.Message,
    Partials.Channel,
    Partials.Reaction,
    Partials.User,
  ],
});

// Event cache & reminder deduplication (prevents duplicate 1h pings and API spam)
const eventCache = { items: [], fetchedAt: 0 };
const EVENT_CACHE_TTL_MS = 3 * 60 * 1000; // 3 minutes
const sentOneHourKeys = new Set();

// ====================== TIME & EVENT HELPERS ======================

function getTimezoneOffsetMs(date, timeZone) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hour12: false,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(date);

  const v = Object.fromEntries(parts.map(p => [p.type, p.value]));
  const asUtc = Date.UTC(
    Number(v.year),
    Number(v.month) - 1,
    Number(v.day),
    Number(v.hour) === 24 ? 0 : Number(v.hour),
    Number(v.minute),
    Number(v.second),
  );
  return asUtc - date.getTime();
}

function getDayBounds(timeZone) {
  const now = new Date();
  const dateStr = now.toLocaleDateString('en-CA', { timeZone });
  const [year, month, day] = dateStr.split('-').map(Number);
  const offsetMs = getTimezoneOffsetMs(now, timeZone);

  const todayStart = Date.UTC(year, month - 1, day, 0, 0, 0) - offsetMs;
  const todayEnd = todayStart + 24 * 60 * 60 * 1000;
  return { todayStart, todayEnd };
}

async function getScheduledEvents(guild, { force = false } = {}) {
  const now = Date.now();
  if (!force && now - eventCache.fetchedAt < EVENT_CACHE_TTL_MS) {
    return eventCache.items;
  }

  try {
    const events = await guild.scheduledEvents.fetch();
    const filtered = [...events.values()]
      .filter(e => !CONFIG.eventNameFilter || e.name.includes(CONFIG.eventNameFilter))
      .sort((a, b) => a.scheduledStartTimestamp - b.scheduledStartTimestamp);

    eventCache.items = filtered;
    eventCache.fetchedAt = now;
    return filtered;
  } catch (err) {
    console.error('[Events] Failed to fetch scheduled events:', err);
    return eventCache.items;
  }
}

function getNextEvent(events) {
  const now = Date.now();
  return events.find(e => e.scheduledStartTimestamp > now) || null;
}

function getTodayEvent(events) {
  const { todayStart, todayEnd } = getDayBounds(CONFIG.timezone);
  return events.find(
    e => e.scheduledStartTimestamp >= todayStart && e.scheduledStartTimestamp < todayEnd,
  ) || null;
}

function calculateFallbackNextEvent(events) {
  if (events.length === 0) return null;
  const lastKnown = events[events.length - 1];
  return {
    id: null,
    guildId: lastKnown.guildId,
    name: lastKnown.name,
    scheduledStartTimestamp:
      lastKnown.scheduledStartTimestamp + CONFIG.eventIntervalDays * 24 * 60 * 60 * 1000,
    status: 1,
  };
}

function ts(unixMs, style = 'F') {
  return `<t:${Math.floor(unixMs / 1000)}:${style}>`;
}

function getRoleMention() {
  return CONFIG.pingRoleId ? `<@&${CONFIG.pingRoleId}>` : '';
}

function createEventLink(event) {
  if (!event || !event.id) return null;
  return `https://discord.com/events/${event.guildId}/${event.id}`;
}

function buildEventEmbed(title, event, note = '') {
  const link = createEventLink(event);
  const lines = [
    `**${event.name}**`,
    '',
    `Date: ${ts(event.scheduledStartTimestamp, 'F')}`,
    `Starts: ${ts(event.scheduledStartTimestamp, 'R')}`,
    link
      ? `Event: [Open in Discord](${link})`
      : 'Event link will appear once Discord generates the next occurrence.',
  ];
  if (note) {
    lines.push('', note);
  }
  return new EmbedBuilder()
    .setTitle(title)
    .setDescription(lines.join('\n'))
    .setColor(CONFIG.embedColor);
}

// ====================== REACTION ROLES ======================

async function handleReactionChange(reaction, user, add) {
  if (user.bot || !REACTION_ROLES.messageId) return;

  try {
    if (reaction.partial) await reaction.fetch();
    if (reaction.message.partial) await reaction.message.fetch();
  } catch (err) {
    console.error('[ReactionRoles] Failed to fetch partial reaction:', err);
    return;
  }

  if (reaction.message.id !== REACTION_ROLES.messageId) return;
  const guild = reaction.message.guild;
  if (!guild) return;

  const emojiKey = reaction.emoji.name || '';
  const roleId =
    REACTION_ROLES.emojiToRole[emojiKey] ||
    REACTION_ROLES.emojiToRole[emojiKey.replace(/\ufe0f/g, '')];
  if (!roleId) return;

  const role = guild.roles.cache.get(roleId) || (await guild.roles.fetch(roleId).catch(() => null));
  if (!role) return;

  const member = await guild.members.fetch(user.id).catch(() => null);
  if (!member || member.user.bot) return;

  try {
    if (add) {
      await member.roles.add(role, 'Reaction role assignment');
      console.log(`[ReactionRoles] + ${member.user.tag} -> ${role.name}`);
    } else {
      await member.roles.remove(role, 'Reaction role removal');
      console.log(`[ReactionRoles] - ${member.user.tag} -> ${role.name}`);
    }
  } catch (err) {
    console.error(`[ReactionRoles] Permission error for role "${role.name}":`, err.message);
  }
}

client.on(Events.MessageReactionAdd, (reaction, user) => {
  handleReactionChange(reaction, user, true);
});

client.on(Events.MessageReactionRemove, (reaction, user) => {
  handleReactionChange(reaction, user, false);
});

// Keep cache fresh whenever events are created/updated/deleted
client.on(Events.GuildScheduledEventCreate, () => { eventCache.fetchedAt = 0; });
client.on(Events.GuildScheduledEventUpdate, () => { eventCache.fetchedAt = 0; });
client.on(Events.GuildScheduledEventDelete, () => { eventCache.fetchedAt = 0; });

// ====================== CRON NOTIFICATIONS ======================

function startCronJobs() {
  if (!CONFIG.guildId || !CONFIG.channelId) {
    console.warn('[Cron] GUILD_ID or CHANNEL_ID missing — scheduled reminders disabled.');
    return;
  }

  // 23:59 — Post next session announcement if a session took place today
  cron.schedule(
    '59 23 * * *',
    async () => {
      try {
        const guild = await client.guilds.fetch(CONFIG.guildId);
        const channel = await client.channels.fetch(CONFIG.channelId);
        const events = await getScheduledEvents(guild, { force: true });
        const todayEvent = getTodayEvent(events);

        if (!todayEvent) return;

        let nextEvent = getNextEvent(events.filter(e => e.id !== todayEvent.id));
        if (!nextEvent) {
          nextEvent = calculateFallbackNextEvent(events);
        }
        if (!nextEvent) return;

        const embed = buildEventEmbed(
          '‹ Next Session ›',
          nextEvent,
          'Mark yourself as **Interested** on the event card.',
        );
        await channel.send({ content: getRoleMention() || undefined, embeds: [embed] });
        console.log(`[Cron 23:59] Announced next session: ${nextEvent.name}`);
      } catch (err) {
        console.error('[Cron 23:59] Error:', err);
      }
    },
    { timezone: CONFIG.timezone },
  );

  // Morning reminder (default 10:00)
  cron.schedule(
    `${CONFIG.dayReminderMinute} ${CONFIG.dayReminderHour} * * *`,
    async () => {
      try {
        const guild = await client.guilds.fetch(CONFIG.guildId);
        const channel = await client.channels.fetch(CONFIG.channelId);
        const events = await getScheduledEvents(guild, { force: true });
        const todayEvent = getTodayEvent(events);

        if (!todayEvent) return;

        const embed = buildEventEmbed('‹ Session Today ›', todayEvent);
        await channel.send({ content: getRoleMention() || undefined, embeds: [embed] });
        console.log(`[Cron Day] Sent day reminder for: ${todayEvent.name}`);
      } catch (err) {
        console.error('[Cron Day] Error:', err);
      }
    },
    { timezone: CONFIG.timezone },
  );

  // Every minute — 1-hour reminder (cached fetch + strict deduplication)
  cron.schedule(
    '* * * * *',
    async () => {
      try {
        const guild = await client.guilds.fetch(CONFIG.guildId);
        const events = await getScheduledEvents(guild);
        const now = Date.now();

        for (const event of events) {
          const msLeft = event.scheduledStartTimestamp - now;
          if (msLeft > 58 * 60 * 1000 && msLeft <= 60 * 60 * 1000) {
            const dedupeKey = `${event.id}:${event.scheduledStartTimestamp}`;
            if (sentOneHourKeys.has(dedupeKey)) continue;

            sentOneHourKeys.add(dedupeKey);
            const channel = await client.channels.fetch(CONFIG.channelId);
            const embed = buildEventEmbed('‹ Starting in 1 Hour ›', event);
            await channel.send({ content: getRoleMention() || undefined, embeds: [embed] });
            console.log(`[Cron 1h] Sent 1-hour reminder for: ${event.name}`);
          }
        }
      } catch (err) {
        console.error('[Cron 1h] Error:', err);
      }
    },
    { timezone: CONFIG.timezone },
  );

  console.log(`[Cron] Jobs active (timezone: ${CONFIG.timezone}).`);
}

// ====================== SLASH COMMANDS ======================

client.on(Events.InteractionCreate, async interaction => {
  if (!interaction.isChatInputCommand()) return;

  const { commandName } = interaction;
  const isEphemeral = ['ping', 'time', 'help'].includes(commandName);

  try {
    await interaction.deferReply(isEphemeral ? { flags: MessageFlags.Ephemeral } : {});

    if (commandName === 'ping') {
      const latency = Date.now() - interaction.createdTimestamp;
      const apiLatency = Math.round(client.ws.ping);
      await interaction.editReply(
        `Pong. Bot latency: **${latency} ms** | Gateway: **${apiLatency} ms**`,
      );
      return;
    }

    if (commandName === 'time') {
      const now = Date.now();
      await interaction.editReply(
        `Current time: ${ts(now, 'F')}\nTimezone: **${CONFIG.timezone}**`,
      );
      return;
    }

    if (commandName === 'help') {
      const embed = new EmbedBuilder()
        .setTitle('‹ Bot Commands ›')
        .setColor(CONFIG.embedColor)
        .addFields(
          { name: '/next', value: 'Show the next scheduled session' },
          { name: '/today', value: 'Show today\'s scheduled session' },
          { name: '/events', value: 'List up to 5 upcoming sessions' },
          { name: '/ping', value: 'Check bot latency and status' },
          { name: '/time', value: 'Show current server time' },
          { name: '/help', value: 'Display this command list' },
        );
      await interaction.editReply({ embeds: [embed] });
      return;
    }

    if (!interaction.guild) {
      await interaction.editReply('This command can only be used inside a server.');
      return;
    }

    if (commandName === 'next') {
      const events = await getScheduledEvents(interaction.guild, { force: true });
      const next = getNextEvent(events) || calculateFallbackNextEvent(events);
      if (!next) {
        await interaction.editReply('No upcoming sessions found.');
        return;
      }
      await interaction.editReply({ embeds: [buildEventEmbed('‹ Next Session ›', next)] });
      return;
    }

    if (commandName === 'today') {
      const events = await getScheduledEvents(interaction.guild, { force: true });
      const today = getTodayEvent(events);
      if (!today) {
        await interaction.editReply('No sessions scheduled for today.');
        return;
      }
      await interaction.editReply({ embeds: [buildEventEmbed('‹ Session Today ›', today)] });
      return;
    }

    if (commandName === 'events') {
      const events = await getScheduledEvents(interaction.guild, { force: true });
      const upcoming = events
        .filter(e => e.scheduledStartTimestamp > Date.now())
        .slice(0, 5);

      if (upcoming.length === 0) {
        await interaction.editReply('No upcoming sessions scheduled.');
        return;
      }

      const list = upcoming
        .map((e, i) => {
          const link = createEventLink(e);
          const linkText = link ? ` — [Open](${link})` : '';
          return `**${i + 1}. ${e.name}**\n${ts(e.scheduledStartTimestamp, 'f')} (${ts(e.scheduledStartTimestamp, 'R')})${linkText}`;
        })
        .join('\n\n');

      const embed = new EmbedBuilder()
        .setTitle('‹ Upcoming Sessions ›')
        .setDescription(list)
        .setColor(CONFIG.embedColor)
        .setFooter({ text: `Total: ${upcoming.length}` });

      await interaction.editReply({ embeds: [embed] });
    }
  } catch (err) {
    console.error(`[Command /${commandName}] Error:`, err);
    try {
      if (interaction.deferred || interaction.replied) {
        await interaction.editReply('An error occurred while executing this command.');
      } else {
        await interaction.reply({
          content: 'An error occurred while executing this command.',
          flags: MessageFlags.Ephemeral,
        });
      }
    } catch (_) {
      // Ignore secondary reply failure
    }
  }
});

// ====================== FOUNDRY VTT HTTP BRIDGE ======================

function startBridgeServer() {
  const MAX_BODY_BYTES = 12 * 1024 * 1024; // 12 MB (covers ~8 MB base64 image)

  const sendJson = (res, status, data) => {
    res.writeHead(status, {
      'Content-Type': 'application/json',
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, X-Bridge-Secret',
    });
    res.end(JSON.stringify(data));
  };

  const server = http.createServer(async (req, res) => {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, X-Bridge-Secret',
        'Access-Control-Max-Age': '86400',
      });
      res.end();
      return;
    }

    const urlPath = (req.url || '/').split('?')[0];

    if (req.method === 'GET' && (urlPath === '/' || urlPath === '/health')) {
      sendJson(res, 200, {
        ok: true,
        bot: client.user?.tag || 'starting',
        ready: client.isReady(),
        bridgeEnabled: Boolean(CONFIG.bridgeSecret),
      });
      return;
    }

    if (req.method === 'POST' && urlPath === '/foundry') {
      if (!CONFIG.bridgeSecret) {
        sendJson(res, 503, { error: 'FOUNDRY_BRIDGE_SECRET is not set in Railway Variables.' });
        return;
      }

      const providedSecret = String(req.headers['x-bridge-secret'] || '').trim();
      if (providedSecret !== CONFIG.bridgeSecret) {
        sendJson(res, 401, { error: 'Invalid bridge secret.' });
        return;
      }

      if (!client.isReady()) {
        sendJson(res, 503, { error: 'Discord bot is still starting up.' });
        return;
      }

      let rawBody = '';
      let byteLen = 0;
      let tooLarge = false;

      req.on('data', chunk => {
        byteLen += chunk.length;
        if (byteLen > MAX_BODY_BYTES) {
          tooLarge = true;
          req.destroy();
          return;
        }
        rawBody += chunk.toString('utf8');
      });

      req.on('end', async () => {
        if (tooLarge) {
          sendJson(res, 413, { error: 'Payload too large (max 12 MB).' });
          return;
        }

        try {
          const body = JSON.parse(rawBody || '{}');
          const targetMap = {
            notifications: CONFIG.channelId,
            dice: CONFIG.diceChannelId,
            art: CONFIG.artChannelId,
          };

          const targetKey = String(body.target || 'dice').toLowerCase();
          const targetChannelId = targetMap[targetKey];
          if (!targetChannelId) {
            sendJson(res, 400, {
              error: `Channel ID for "${targetKey}" is not configured in Railway Variables.`,
            });
            return;
          }

          const channel = await client.channels.fetch(targetChannelId);
          if (!channel || !channel.isTextBased()) {
            sendJson(res, 404, { error: `Discord channel ${targetChannelId} not found.` });
            return;
          }

          const msgPayload = {};
          if (body.content) msgPayload.content = String(body.content);
          if (Array.isArray(body.embeds) && body.embeds.length > 0) {
            msgPayload.embeds = body.embeds;
          }

          if (body.imageBase64) {
            const filename = String(body.imageFilename || 'foundry_art.png').replace(/[^a-zA-Z0-9._-]/g, '_');
            const buffer = Buffer.from(body.imageBase64, 'base64');
            msgPayload.files = [new AttachmentBuilder(buffer, { name: filename })];
            if (msgPayload.embeds?.[0]) {
              msgPayload.embeds[0].image = { url: `attachment://${filename}` };
            }
          }

          if (!msgPayload.content && !msgPayload.embeds && !msgPayload.files) {
            sendJson(res, 400, { error: 'Empty message payload.' });
            return;
          }

          await channel.send(msgPayload);
          console.log(`[FoundryBridge] Posted to #${targetKey} (${targetChannelId})`);
          sendJson(res, 200, { ok: true, target: targetKey });
        } catch (err) {
          console.error('[FoundryBridge] Error:', err);
          sendJson(res, 500, { error: err.message || 'Internal server error' });
        }
      });
      return;
    }

    sendJson(res, 404, { error: 'Not found' });
  });

  server.listen(CONFIG.port, '0.0.0.0', () => {
    console.log(
      `[FoundryBridge] HTTP server listening on port ${CONFIG.port} (${
        CONFIG.bridgeSecret ? 'enabled' : 'set FOUNDRY_BRIDGE_SECRET to enable'
      })`,
    );
  });

  return server;
}

// ====================== STARTUP & SHUTDOWN ======================

client.once(Events.ClientReady, async () => {
  console.log(`[Ready] Logged in as ${client.user.tag}`);
  console.log(
    `[ReactionRoles] ${
      REACTION_ROLES.messageId
        ? `Watching message ${REACTION_ROLES.messageId}`
        : 'Disabled (set ROLE_MESSAGE_ID to enable)'
    }`,
  );

  if (CONFIG.autoDeployCommands && process.env.CLIENT_ID && CONFIG.guildId) {
    try {
      await deployCommands();
    } catch (err) {
      console.error('[Startup] Auto-deploy commands failed:', err.message);
    }
  }

  startCronJobs();
  startBridgeServer();
});

process.on('unhandledRejection', err => {
  console.error('[Process] Unhandled rejection:', err);
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    console.log(`[Process] Received ${signal}, shutting down cleanly...`);
    client.destroy();
    process.exit(0);
  });
}

client.on(Events.Error, err => {
  console.error('[Discord Error]', err);
});

client.on(Events.Warn, msg => {
  console.warn('[Discord Warn]', msg);
});

client.on(Events.ShardError, err => {
  console.error('[Shard Error]', err);
});

client.on(Events.ShardDisconnect, (event, shardId) => {
  console.error(`[Shard ${shardId} Disconnect] code=${event.code} reason=${event.reason || 'none'}`);
});

client.rest.on('rateLimited', info => {
  console.warn(`[REST RateLimit] route=${info.route} retryAfter=${info.timeToReset}ms global=${info.global}`);
});

if (!CONFIG.token) {
  console.error('Fatal: TOKEN environment variable is missing.');
  process.exit(1);
}

console.log(`[Startup] Logging in to Discord (token length: ${CONFIG.token.length})...`);

const loginWatchdog = setTimeout(() => {
  if (!client.isReady()) {
    console.warn(
      '[Startup] Still waiting for Discord Gateway after 20s. ' +
      'Check: 1) Server Members Intent enabled in Discord Developer Portal, ' +
      '2) TOKEN is valid, 3) Railway region/IP not rate-limited by Discord.',
    );
  }
}, 20_000);
loginWatchdog.unref();

client.login(CONFIG.token).catch(err => {
  console.error('[Login Fatal]', err.code || err.name, '-', err.message);
  process.exit(1);
});