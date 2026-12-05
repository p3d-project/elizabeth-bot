import 'dotenv/config';
import { REST, Routes, SlashCommandBuilder, PermissionFlagsBits, ChannelType } from 'discord.js';

const commands = [
  new SlashCommandBuilder()
    .setName('set_config')
    .setDescription('Configure the automated ticketing system (Admin only)')
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
    .addRoleOption(opt => opt.setName('applicant_role').setDescription('Applicant role').setRequired(true))
    .addRoleOption(opt => opt.setName('team_lead_role').setDescription('Team Lead role for pinging').setRequired(true))
    .addChannelOption(opt => opt.setName('app_channel').setDescription('Channel where private threads will be created').setRequired(true))
    .addStringOption(opt => opt.setName('form_link').setDescription('Application link form').setRequired(true))
    .addIntegerOption(opt => opt.setName('auto_ping_duration').setDescription('Time (in days) before applicant is pinged to continue form before form auto deletion').setRequired(true))
    .addIntegerOption(opt => opt.setName('auto_deletion_duration').setDescription('Time (in hours) before applicant form is deleted after an auto ping'))
    .addChannelOption(opt => opt.setName('private_channel').setDescription('Channel where /create_private threads are made (defaults to app_channel)').addChannelTypes(ChannelType.GuildText)),

  new SlashCommandBuilder()
    .setName('create_private')
    .setDescription('Create a private conversation thread')
    .addStringOption(opt => opt.setName('title').setDescription('Thread title').setMaxLength(100).setRequired(true)),
    
  new SlashCommandBuilder()
    .setName('approve')
    .setDescription('Approve an applicant for one or more roles')
    .addUserOption(opt => opt.setName('user').setDescription('The applicant').setRequired(true))
    .addRoleOption(opt => opt.setName('role1').setDescription('First role').setRequired(true))
    .addRoleOption(opt => opt.setName('role2').setDescription('Second role').setRequired(false)),

  new SlashCommandBuilder()
    .setName('reject')
    .setDescription('Decline an applicant')
    .addUserOption(opt => opt.setName('user').setDescription('The applicant').setRequired(true))
    .addRoleOption(opt => opt.setName('role1').setDescription('First role to decline (leave empty for all)').setRequired(false))
    .addRoleOption(opt => opt.setName('role2').setDescription('Second role').setRequired(false)),

  new SlashCommandBuilder()
    .setName('close_ticket')
    .setDescription('Finish the application, remove Applicant role, and archive thread')
    .addUserOption(opt => opt.setName('user').setDescription('The applicant').setRequired(true))
];

const rest = new REST({ version: '10' }).setToken(process.env.DISCORD_TOKEN);

(async () => {
  try {
    console.log('Started refreshing application (/) commands.');
    await rest.put(Routes.applicationCommands(process.env.APP_ID), { body: commands });
    console.log('Successfully reloaded application (/) commands.');
  } catch (error) {
    console.error(error);
  }
})();