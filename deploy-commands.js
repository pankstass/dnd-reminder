require('dotenv').config();
const { REST, Routes } = require('discord.js');
const { commands } = require('./commands');

async function deployCommands() {
  const { TOKEN, CLIENT_ID, GUILD_ID } = process.env;
  if (!TOKEN || !CLIENT_ID || !GUILD_ID) {
    throw new Error('Missing required env vars: TOKEN, CLIENT_ID, GUILD_ID');
  }

  const rest = new REST({ version: '10' }).setToken(TOKEN);
  console.log(`[Commands] Registering ${commands.length} guild slash commands...`);

  await rest.put(
    Routes.applicationGuildCommands(CLIENT_ID, GUILD_ID),
    { body: commands },
  );

  console.log('[Commands] Slash commands registered successfully.');
}

if (require.main === module) {
  deployCommands().catch(err => {
    console.error('[Commands] Registration failed:', err);
    process.exit(1);
  });
}

module.exports = { deployCommands };
