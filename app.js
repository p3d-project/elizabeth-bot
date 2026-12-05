import 'dotenv/config';
import fs from 'fs';
import { Client, GatewayIntentBits, Events, ChannelType } from 'discord.js';

const configPath = './config.json';
const threadsPath = './threads.json';

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const DEFAULT_DELETION_HOURS = 24; // used if auto_deletion_duration isn't set
const SWEEP_INTERVAL = 60 * 1000;  // how often to check threads (1 minute)

// --- CONFIG MANAGEMENT ---
function loadConfig() {
  if (fs.existsSync(configPath)) {
    return JSON.parse(fs.readFileSync(configPath, 'utf8'));
  }
  return { APPLICANT_ROLE_ID: null, TEAM_LEAD_ROLE_ID: null, APP_CHANNEL_ID: null, PRIVATE_CHANNEL_ID: null, FORM_LINK: null, AUTO_PING_DURATION: null, AUTO_DELETION_DURATION: null };
}

function saveConfig(config) {
  fs.writeFileSync(configPath, JSON.stringify(config, null, 2));
}

let appConfig = loadConfig();

// --- THREAD ACTIVITY TRACKING (persisted so timers survive restarts) ---
// Shape: { [threadId]: { userId, lastActivity, pingedAt } }
// NOTE: only application threads are tracked. Private threads are never auto-deleted.
function loadThreads() {
  if (fs.existsSync(threadsPath)) {
    return JSON.parse(fs.readFileSync(threadsPath, 'utf8'));
  }
  return {};
}

function saveThreads() {
  fs.writeFileSync(threadsPath, JSON.stringify(trackedThreads, null, 2));
}

let trackedThreads = loadThreads();

function trackThread(threadId, userId) {
  trackedThreads[threadId] = { userId, lastActivity: Date.now(), pingedAt: null };
  saveThreads();
}

function untrackThread(threadId) {
  if (trackedThreads[threadId]) {
    delete trackedThreads[threadId];
    saveThreads();
  }
}

// --- INACTIVITY SWEEP ---
let sweeping = false;

async function sweepThreads() {
  if (sweeping) return; // avoid overlapping runs
  sweeping = true;

  try {
    const pingDays = Number(appConfig.AUTO_PING_DURATION);
    if (!pingDays) return; // feature not configured

    const deleteHours = Number(appConfig.AUTO_DELETION_DURATION) || DEFAULT_DELETION_HOURS;
    const now = Date.now();

    for (const [threadId, data] of Object.entries(trackedThreads)) {
      try {
        const needsPing = !data.pingedAt && now - data.lastActivity >= pingDays * DAY;
        const needsDelete = data.pingedAt && now - data.pingedAt >= deleteHours * HOUR;
        if (!needsPing && !needsDelete) continue;

        // 10003 = Unknown Channel (thread was already deleted manually)
        const thread = await client.channels.fetch(threadId).catch(err => {
          if (err.code === 10003) return null;
          throw err;
        });

        if (!thread) {
          untrackThread(threadId);
          continue;
        }

        if (needsPing) {
          const deleteAt = Math.floor((now + deleteHours * HOUR) / 1000);
          if (thread.archived) await thread.setArchived(false).catch(() => {});

          await thread.send(
            `<@${data.userId}> ‼️ Your application has been inactive for ${pingDays} day${pingDays === 1 ? '' : 's'}.\n\n` +
            `This thread will be **deleted <t:${deleteAt}:R>** (in ${deleteHours} hour${deleteHours === 1 ? '' : 's'}). To continue your application, please fill out the attached applicant form & send a message in the chat.`
          );

          data.pingedAt = now;
          saveThreads();
        } else if (needsDelete) {
          // Remove the applicant role so they can re-trigger onboarding later
          const member = await thread.guild.members.fetch(data.userId).catch(() => null);
          if (member && appConfig.APPLICANT_ROLE_ID) {
            await member.roles.remove(appConfig.APPLICANT_ROLE_ID).catch(err =>
              console.error('Could not remove applicant role on auto-delete:', err)
            );
          }

          await thread.delete('Application inactive - auto deleted');
          untrackThread(threadId);
        }
      } catch (error) {
        console.error(`Sweep error for thread ${threadId}:`, error);
      }
    }
  } finally {
    sweeping = false;
  }
}

// --- BOT INITIALIZATION ---
const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMembers,  // Required to listen to role changes
    GatewayIntentBits.GuildMessages  // Required to detect messages in threads (no privileged intent needed)
  ]
});

client.once(Events.ClientReady, c => {
  console.log(`Ready! Logged in as ${c.user.tag}`);
  sweepThreads();
  setInterval(sweepThreads, SWEEP_INTERVAL);
});

// --- RESET TIMER ON ACTIVITY ---
client.on(Events.MessageCreate, message => {
  if (message.author.bot) return;                 // ignore the bot itself (and other bots)
  if (!message.channel.isThread()) return;

  const entry = trackedThreads[message.channelId];
  if (!entry) return;

  entry.lastActivity = Date.now();
  entry.pingedAt = null; // cancels any pending deletion
  saveThreads();
});

// --- AUTOMATED ONBOARDING TRIGGER ---
client.on(Events.GuildMemberUpdate, async (oldMember, newMember) => {
  if (!appConfig.APPLICANT_ROLE_ID || !appConfig.APP_CHANNEL_ID || !appConfig.FORM_LINK) return;

  const hadRole = oldMember.roles.cache.has(appConfig.APPLICANT_ROLE_ID);
  const hasRole = newMember.roles.cache.has(appConfig.APPLICANT_ROLE_ID);

  // If the user JUST received the trigger role from Discord Onboarding
  if (!hadRole && hasRole) {
    try {
      const channel = await newMember.guild.channels.fetch(appConfig.APP_CHANNEL_ID);
      if (!channel) return;

      // Create the private thread
      const thread = await channel.threads.create({
        name: `app-${newMember.user.username}`,
        type: ChannelType.PrivateThread,
        invitable: false,
        autoArchiveDuration: 10080 // 7 days, so Discord doesn't archive it before our timers fire
      });

      // Start tracking inactivity for this thread
      trackThread(thread.id, newMember.id);

      // Ping user and send instructions
      await thread.send(`Welcome <@${newMember.id}>!\n\nTo continue your application, please fill out this form: **[Team Application Form](${appConfig.FORM_LINK})**\n\nOnce completed, our Team Leads (<@&${appConfig.TEAM_LEAD_ROLE_ID}>) will review it and reply to you directly in this thread.`);

    } catch (error) {
      console.error('Failed to execute automated workflow:', error);
    }
  }
});

// --- SLASH COMMANDS ---
client.on(Events.InteractionCreate, async interaction => {
  if (!interaction.isChatInputCommand()) return;

  const { commandName } = interaction;

  if (commandName === 'set_config') {
    appConfig.APPLICANT_ROLE_ID = interaction.options.getRole('applicant_role').id;
    appConfig.TEAM_LEAD_ROLE_ID = interaction.options.getRole('team_lead_role').id;
    appConfig.APP_CHANNEL_ID = interaction.options.getChannel('app_channel').id;
    appConfig.FORM_LINK = interaction.options.getString('form_link');
    appConfig.AUTO_PING_DURATION = interaction.options.getInteger('auto_ping_duration');
    appConfig.AUTO_DELETION_DURATION = interaction.options.getInteger('auto_deletion_duration') ?? DEFAULT_DELETION_HOURS;
    appConfig.PRIVATE_CHANNEL_ID = interaction.options.getChannel('private_channel')?.id ?? appConfig.APP_CHANNEL_ID;
    saveConfig(appConfig);

    await interaction.reply({ content: '✅ Configuration saved successfully!', ephemeral: true });
  }

  if (commandName === 'create_private') {
    // Falls back to the application channel if no private channel has been set
    const parentId = appConfig.PRIVATE_CHANNEL_ID;
    if (!parentId) {
      return interaction.reply({ content: '❗️ No channel configured. Run `/set_config` first.', ephemeral: true });
    }

    try {
      const channel = await interaction.guild.channels.fetch(parentId);
      const title = interaction.options.getString('title');

      const thread = await channel.threads.create({
        name: title,
        type: ChannelType.PrivateThread,
        invitable: false,
        autoArchiveDuration: 10080
      });

      await thread.send(`<@&${appConfig.TEAM_LEAD_ROLE_ID}>`);
      await interaction.reply({ content: `🔒 Private thread created: <#${thread.id}>` });
    } catch (error) {
      console.error('Failed to create private thread:', error);
      await interaction.reply({ content: '❗️ Failed to create the private thread.', ephemeral: true });
    }
  }

  if (commandName === 'approve') {
    const targetMember = await interaction.guild.members.fetch(interaction.options.getUser('user').id);
    
    // Gather all provided roles
    const rolesToAssign = [
      interaction.options.getRole('role1'),
      interaction.options.getRole('role2'),
    ].filter(role => role !== null);

    try {
      for (const role of rolesToAssign) {
        await targetMember.roles.add(role.id);
      }
      
      const roleMentions = rolesToAssign.map(r => `<@&${r.id}>`).join(', ');
      await interaction.reply({ content: `✅ Application approved for: ${roleMentions}. Welcome to the team!` });
    } catch (error) {
      console.error(error);
      await interaction.reply({ content: '❗️ Failed to assign roles. Check bot hierarchy.', ephemeral: true });
    }
  }

  if (commandName === 'reject') {
    const rolesToReject = [
      interaction.options.getRole('role1'),
      interaction.options.getRole('role2'),
    ].filter(role => role !== null);

    const roleMentions = rolesToReject.length > 0 
      ? rolesToReject.map(r => `<@&${r.id}>`).join(', ') 
      : 'all applied positions';

    await interaction.reply({ content: `❌ Application declined for: ${roleMentions}. Feel free to apply again at a later date.` });
  }

  if (commandName === 'close_ticket') {
    const targetMember = await interaction.guild.members.fetch(interaction.options.getUser('user').id);
    
    try {
      await targetMember.roles.remove(appConfig.APPLICANT_ROLE_ID);
      await interaction.reply({ content: '❗️ Ticket closed. Archiving thread in 5 seconds...' });
      untrackThread(interaction.channelId); // stop the inactivity timer
      await interaction.channel.setLocked(true);

      setTimeout(async () => {
        try {
          await interaction.channel.delete('Application deleted');
        } catch (err) {
          console.error('Non-fatal error deleting thread:', err);
        }
      }, 5000);
    } catch (error) {
      console.error(error);
      await interaction.reply({ content: '❗️ Failed to remove applicant role.', ephemeral: true });
    }
  }
});

// Start the bot
client.login(process.env.DISCORD_TOKEN);