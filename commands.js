const { SlashCommandBuilder } = require('discord.js');

const commands = [
  new SlashCommandBuilder()
    .setName('next')
    .setDescription('Show the next scheduled session'),

  new SlashCommandBuilder()
    .setName('today')
    .setDescription('Show today\'s scheduled session'),

  new SlashCommandBuilder()
    .setName('events')
    .setDescription('List upcoming scheduled sessions'),

  new SlashCommandBuilder()
    .setName('ping')
    .setDescription('Check bot latency and status'),

  new SlashCommandBuilder()
    .setName('time')
    .setDescription('Show current server time in configured timezone'),

  new SlashCommandBuilder()
    .setName('help')
    .setDescription('List all available bot commands'),
].map(cmd => cmd.toJSON());

module.exports = { commands };
