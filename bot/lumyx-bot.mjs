// ============================================================
//  Lumyx Obfuscator v2.0 — Bot Discord Integrado ao Loadstring Raw
//  Configure DISCORD_TOKEN, DISCORD_CLIENT_ID e LUMYX_API_URL no ambiente.
//  Exemplo: DISCORD_TOKEN=... DISCORD_CLIENT_ID=... node bot/lumyx-bot.mjs
// ============================================================

import {
  AttachmentBuilder,
  Client,
  EmbedBuilder,
  GatewayIntentBits,
  REST,
  Routes,
  SlashCommandBuilder,
} from "discord.js";

const TOKEN = process.env.DISCORD_TOKEN;
const CLIENT_ID = process.env.DISCORD_CLIENT_ID;
const LUMYX_API_URL = (
  process.env.LUMYX_API_URL || "https://lumyx-obfuscator.vercel.app"
).replace(/\/+$/, "");
const PREFIX = "!";
const PURPLE = 0x8b5cf6;

if (!TOKEN || !CLIENT_ID) {
  console.error(
    "[LUMYX BOT] Defina as variáveis de ambiente DISCORD_TOKEN e DISCORD_CLIENT_ID antes de iniciar."
  );
  process.exit(1);
}

async function obfuscateViaLumyxApi(code, fileName, preset = "lumyx-quantum") {
  const res = await fetch(`${LUMYX_API_URL}/api/obfuscate`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      code,
      publishRaw: true,
      options: {
        preset,
        patternStyle: "slash-wave",
        identifierStyle: "zigzag",
        fileName,
      },
      rawOptions: {
        title: fileName,
        executorOnly: false,
      },
    }),
  });

  const data = await res.json();
  if (!res.ok) {
    throw new Error(data?.error || "Falha na API do Lumyx Obfuscator");
  }
  return data;
}

async function registerSlashCommands() {
  const commands = [
    new SlashCommandBuilder()
      .setName("obf")
      .setDescription("Obfusca seu script Luau com Lumyx /\\/\\/\\ VM + Loadstring Raw")
      .addAttachmentOption((opt) =>
        opt
          .setName("arquivo")
          .setDescription("Arquivo .lua, .luau ou .txt")
          .setRequired(false)
      )
      .addStringOption((opt) =>
        opt
          .setName("script")
          .setDescription("Cole seu código Luau aqui")
          .setRequired(false)
      )
      .addStringOption((opt) =>
        opt
          .setName("modo")
          .setDescription("Nível de proteção Lumyx")
          .addChoices(
            { name: "Quantum /\\/\\/\\ (Recomendado)", value: "lumyx-quantum" },
            { name: "Swift Ultra-Leve", value: "lumyx-swift" },
            { name: "Phantom Dual-VM", value: "lumyx-phantom" }
          )
          .setRequired(false)
      )
      .toJSON(),
  ];

  const rest = new REST({ version: "10" }).setToken(TOKEN);
  await rest.put(Routes.applicationCommands(CLIENT_ID), { body: commands });
  console.log("[LUMYX BOT] Slash commands registrados com sucesso!");
}

async function handleLumyxObf(respond, code, fileName, preset, userMention) {
  const data = await obfuscateViaLumyxApi(code, fileName, preset);
  const baseName = fileName.replace(/\.(lua|luau|txt)$/i, "") || "script";
  const outName = `Lumyx_${baseName}.lua`;

  const buf = Buffer.from(data.code, "utf8");
  const attachment = new AttachmentBuilder(buf, { name: outName });

  const sizeKb = (data.metrics.obfuscatedBytes / 1024).toFixed(1);
  const loadstringCode = data.raw?.loadstring || "-- indisponível";

  return respond({
    embeds: [
      new EmbedBuilder()
        .setColor(PURPLE)
        .setTitle("⚡ Lumyx Obfuscator v2.0 — Concluído")
        .setDescription(
          `**Loadstring Raw Pronto:**\n\`\`\`lua\n${loadstringCode}\n\`\`\``
        )
        .addFields(
          { name: "Arquivo", value: `\`${outName}\``, inline: true },
          { name: "Tamanho", value: `\`${sizeKb} KB (-${data.metrics.compressionSavedPct}% BPE)\``, inline: true },
          { name: "Tempo", value: `\`${data.metrics.elapsedMs} ms\``, inline: true },
          { name: "Solicitante", value: userMention, inline: false }
        )
        .setFooter({ text: "Lumyx Quantum Weave VM · /\\/\\/\\" })
        .setTimestamp(),
    ],
    files: [attachment],
  });
}

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
  ],
});

client.once("ready", async () => {
  console.log(`[LUMYX BOT] Online como ${client.user.tag}`);
  await registerSlashCommands();
});

client.on("interactionCreate", async (interaction) => {
  if (!interaction.isChatInputCommand() || interaction.commandName !== "obf") return;
  await interaction.deferReply({ ephemeral: true });

  const attachment = interaction.options.getAttachment("arquivo");
  const scriptText = interaction.options.getString("script");
  const preset = interaction.options.getString("modo") || "lumyx-quantum";

  try {
    if (attachment) {
      const code = await (await fetch(attachment.url)).text();
      await handleLumyxObf(
        (p) => interaction.editReply(p),
        code,
        attachment.name || "script.lua",
        preset,
        `<@${interaction.user.id}>`
      );
    } else if (scriptText) {
      await handleLumyxObf(
        (p) => interaction.editReply(p),
        scriptText,
        "script.lua",
        preset,
        `<@${interaction.user.id}>`
      );
    } else {
      await interaction.editReply("Envie um arquivo `.lua` ou preencha `script:`.");
    }
  } catch (err) {
    await interaction.editReply(`Erro ao obfuscar: \`${err.message}\``);
  }
});

client.on("messageCreate", async (message) => {
  if (message.author.bot || !message.content.startsWith(PREFIX)) return;
  const args = message.content.slice(PREFIX.length).trim().split(/\s+/);
  if (args.shift()?.toLowerCase() !== "obf") return;

  try {
    if (message.attachments.size > 0) {
      const att = message.attachments.first();
      const code = await (await fetch(att.url)).text();
      await handleLumyxObf(
        (p) => message.reply(p),
        code,
        att.name || "script.lua",
        "lumyx-quantum",
        `<@${message.author.id}>`
      );
    } else if (args.length > 0) {
      await handleLumyxObf(
        (p) => message.reply(p),
        args.join(" "),
        "script.lua",
        "lumyx-quantum",
        `<@${message.author.id}>`
      );
    }
  } catch (err) {
    await message.reply(`Erro ao obfuscar: \`${err.message}\``);
  }
});

client.login(TOKEN);
