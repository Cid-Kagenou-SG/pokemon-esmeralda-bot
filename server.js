const fs = require('fs');
const path = require('path');
const net = require('net');
const express = require('express');
const { Client, GatewayIntentBits, SlashCommandBuilder, REST, Routes } = require('discord.js');

require('dotenv').config();
// ============================================================
// CONFIGURACIÓN
// ============================================================
const COMUNICACION_DIR = path.join(__dirname, 'comunicacion');
const ESTADO_FILE      = path.join(COMUNICACION_DIR, 'estado.json');

const DISCORD_TOKEN = process.env.DISCORD_TOKEN;
const CLIENT_ID     = process.env.CLIENT_ID;
const GUILD_ID      = process.env.GUILD_ID;

if (!DISCORD_TOKEN || !CLIENT_ID || !GUILD_ID) {
    console.error('[CONFIG] Faltan variables en .env (DISCORD_TOKEN, CLIENT_ID, GUILD_ID).');
    process.exit(1);
}

// Asegurar carpeta de comunicación
if (!fs.existsSync(COMUNICACION_DIR)) {
    fs.mkdirSync(COMUNICACION_DIR, { recursive: true });
}

// ============================================================
// VARIABLES GLOBALES
// ============================================================
let estadoActual = null;
let socketLua = null;           // Socket TCP con Lua (mGBA)
let comandoPendiente = null;     // Comando recibido de Discord esperando envío
let esperandoComando = false;    // true cuando Lua está en receive() bloqueante

// ============================================================
// FUNCIONES AUXILIARES
// ============================================================
function guardarEstado(estado) {
    estadoActual = estado;
    fs.writeFileSync(ESTADO_FILE, JSON.stringify(estado, null, 2));
}

// ============================================================
// SERVIDOR TCP (puerto 3001) — Comunicación con Lua/mGBA
// ============================================================
const tcpServer = net.createServer((socket) => {
    console.log('[TCP] Lua conectado desde', socket.remoteAddress + ':' + socket.remotePort);
    socketLua = socket;
    
    socket.on('data', (data) => {
        // Lua envía estado del combate como JSON línea por línea
        const lineas = data.toString().split('\n');
        for (const linea of lineas) {
            if (!linea.trim()) continue;
            try {
                const msg = JSON.parse(linea);
                
                if (msg.tipo === 'estado') {
                    guardarEstado(msg.datos);
                    console.log('[TCP] Estado recibido — Turno:', msg.datos.turno, '| Esperando:', msg.datos.esperandoComando);
                }
                else if (msg.tipo === 'heartbeat') {
                    // Solo confirmar que está vivo
                }
            } catch (e) {
                // Ignorar líneas malformadas
            }
        }
    });
    
    socket.on('close', () => {
        console.log('[TCP] Lua desconectado');
        socketLua = null;
    });
    
    socket.on('error', (e) => {
        console.log('[TCP] Error:', e.message);
    });
});

tcpServer.listen(3001, () => {
    console.log('[TCP] Servidor escuchando en puerto 3001 (para Lua/mGBA)');
});

// ============================================================
// FUNCIÓN: Enviar comando a Lua vía TCP
// ============================================================
function enviarComandoALua(accion, param) {
    if (!socketLua || socketLua.destroyed) {
        console.log('[TCP] ERROR: Lua no conectado');
        return false;
    }
    
    const cmd = JSON.stringify({ accion, param }) + '\n';
    socketLua.write(cmd);
    console.log('[TCP] Comando enviado a Lua:', accion, param);
    return true;
}

// ============================================================
// EXPRESS (puerto 3000) — API HTTP para debug
// ============================================================
const app = express();
app.use(express.json());

app.get('/estado', (req, res) => {
    if (estadoActual) {
        res.json(estadoActual);
    } else {
        res.status(404).json({ error: 'No hay estado disponible' });
    }
});

// Endpoint directo para pruebas sin Discord
app.get('/comando', (req, res) => {
    const { accion, param } = req.query;
    if (!accion || !param) {
        return res.status(400).json({ error: 'Faltan parametros: accion y param' });
    }
    
    const ok = enviarComandoALua(accion, param);
    res.json({ ok, accion, param, enviado: ok });
});

app.listen(3000, () => {
    console.log('[HTTP] API en http://localhost:3000');
    console.log('[HTTP] GET /estado — Ver estado del combate');
    console.log('[HTTP] GET /comando?accion=mov&param=2 — Enviar comando directo');
});

// ============================================================
// SLASH COMMANDS DE DISCORD
// ============================================================
const commands = [
    new SlashCommandBuilder()
        .setName('estado')
        .setDescription('Ver el estado actual del combate'),
    new SlashCommandBuilder()
        .setName('mov')
        .setDescription('Usar un movimiento')
        .addIntegerOption(option =>
            option.setName('slot')
                .setDescription('Slot del movimiento (1-4)')
                .setRequired(true)
                .setMinValue(1)
                .setMaxValue(4)),
    new SlashCommandBuilder()
        .setName('swap')
        .setDescription('Cambiar de Pokémon')
        .addIntegerOption(option =>
            option.setName('slot')
                .setDescription('Slot del Pokémon (1-6)')
                .setRequired(true)
                .setMinValue(1)
                .setMaxValue(6)),
    new SlashCommandBuilder()
        .setName('team')
        .setDescription('Ver el equipo completo del rival'),
    new SlashCommandBuilder()
        .setName('ayuda')
        .setDescription('Mostrar ayuda de comandos'),
].map(cmd => cmd.toJSON());

// ============================================================
// REGISTRAR COMANDOS EN DISCORD
// ============================================================
const rest = new REST({ version: '10' }).setToken(DISCORD_TOKEN);

(async () => {
    try {
        console.log('[Discord] Registrando Slash Commands...');
        await rest.put(
            Routes.applicationGuildCommands(CLIENT_ID, GUILD_ID),
            { body: commands }
        );
        console.log('[Discord] Slash Commands registrados.');
    } catch (error) {
        console.error('[Discord] Error registrando comandos:', error.message);
    }
})();

// ============================================================
// BOT DE DISCORD
// ============================================================
const client = new Client({
    intents: [GatewayIntentBits.Guilds]
});

client.once('ready', () => {
    console.log(`[Discord] Bot conectado como ${client.user.tag}`);
    console.log('');
    console.log('═══════════════════════════════════════════════════');
    console.log('  COMANDOS DISPONIBLES:');
    console.log('    /estado  — Ver estado del combate');
    console.log('    /mov [1-4]   — Forzar movimiento del rival');
    console.log('    /swap [1-6]  — Forzar cambio del rival');
    console.log('    /team  — Ver equipo completo');
    console.log('    /ayuda   — Mostrar esta ayuda');
    console.log('═══════════════════════════════════════════════════');
});

client.on('interactionCreate', async (interaction) => {
    if (!interaction.isChatInputCommand()) return;

    const { commandName } = interaction;

    // ── /estado ─────────────────────────────────────────────
    if (commandName === 'estado') {
        if (!estadoActual || !estadoActual.enCombate) {
            return interaction.reply({
                content: '🎮 No hay combate activo.',
                ephemeral: true
            });
        }

        const j = estadoActual.jugador;
        const r = estadoActual.rival;

        const embed = {
            color: 0x0099ff,
            title: `⚔️ Turno ${estadoActual.turno}`,
            fields: [
                {
                    name: '🟦 Tu Pokémon',
                    value: `Species: ${j.species}\nHP: ${j.hp}/${j.maxHp}\nNv: ${j.level}`,
                    inline: true
                },
                {
                    name: '🟥 Rival',
                    value: `Species: ${r.species}\nHP: ${r.hp}/${r.maxHp}\nNv: ${r.level}`,
                    inline: true
                }
            ],
            footer: {
                text: estadoActual.esperandoComando
                    ? '⏳ Esperando comando del rival...'
                    : '✅ Comando recibido'
            }
        };

        await interaction.reply({ embeds: [embed] });
        return;
    }

    // ── /mov ────────────────────────────────────────────────
    if (commandName === 'mov') {
        const slot = interaction.options.getInteger('slot');
        
        if (!estadoActual || !estadoActual.esperandoComando) {
            return interaction.reply({
                content: '⏳ No es momento de elegir movimiento. Espera a que sea turno del rival.',
                ephemeral: true
            });
        }

        const ok = enviarComandoALua('mov', slot.toString());
        
        if (ok) {
            await interaction.reply(`✅ **Movimiento ${slot}** enviado al rival.`);
        } else {
            await interaction.reply({
                content: '❌ Error: Lua no está conectado. Verifica que mGBA esté corriendo.',
                ephemeral: true
            });
        }
        return;
    }

    // ── /swap ───────────────────────────────────────────────
    if (commandName === 'swap') {
        const slot = interaction.options.getInteger('slot');
        
        if (!estadoActual || !estadoActual.esperandoComando) {
            return interaction.reply({
                content: '⏳ No es momento de cambiar. Espera a que sea turno del rival.',
                ephemeral: true
            });
        }

        const ok = enviarComandoALua('swap', slot.toString());
        
        if (ok) {
            await interaction.reply(`🔄 **Cambio al Pokémon ${slot}** enviado al rival.`);
        } else {
            await interaction.reply({
                content: '❌ Error: Lua no está conectado.',
                ephemeral: true
            });
        }
        return;
    }

    // ── /team ─────────────────────────────────────────────
    if (commandName === 'team') {
        if (!estadoActual || !estadoActual.enCombate) {
            return interaction.reply({
                content: '🎮 No hay combate activo.',
                ephemeral: true
            });
        }

        let texto = '**🟥 Equipo del Rival:**\n\n';
        if (estadoActual.equipoRival && estadoActual.equipoRival.length > 0) {
            estadoActual.equipoRival.forEach((mon, i) => {
                const estadoVida = mon.hp <= 0 ? '💀 (Debilitado)' : `❤️ HP: ${mon.hp}/${mon.maxHp}`;
                texto += `**[${i + 1}]** Species: ${mon.species} | Nv: ${mon.level} | ${estadoVida}\n`;
                if (mon.moves && mon.moves.length > 0) {
                    texto += `     Movs: ${mon.moves.join(', ')}\n`;
                }
            });
        } else {
            texto += 'No hay datos de equipo disponibles.';
        }

        await interaction.reply(texto);
        return;
    }

    // ── /ayuda ──────────────────────────────────────────────
    if (commandName === 'ayuda') {
        await interaction.reply({
            content: '📋 **Comandos disponibles:**\n\n' +
                '`/mov [1-4]` — Forzar movimiento del rival\n' +
                '`/swap [1-6]` — Forzar cambio del rival\n' +
                '`/estado` — Ver estado actual del combate\n' +
                '`/team` — Ver equipo completo del rival\n' +
                '`/ayuda` — Mostrar esta ayuda\n\n' +
                '💡 **Cómo funciona:**\n' +
                '1. Inicia un combate en mGBA\n' +
                '2. Elige tu movimiento normalmente\n' +
                '3. Cuando sea turno del rival, el juego se pausará\n' +
                '4. Usa `/mov [slot]` para forzar la acción del rival\n' +
                '5. El juego se reanudará y el rival ejecutará tu comando',
            ephemeral: true
        });
        return;
    }
});

// ============================================================
// INICIAR BOT
// ============================================================
client.login(DISCORD_TOKEN).catch(err => {
    console.error('[Discord] Error al conectar:', err.message);
});

// Monitor de conexión
setInterval(() => {
    if (!socketLua) {
        console.log('[TCP] Lua no conectado — esperando conexión...');
    }
}, 10000);

console.log('Servidor iniciado. Esperando conexiones...');