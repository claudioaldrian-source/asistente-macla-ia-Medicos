
/**
 * MACLA‑IA Assistant (Profesional) — server.js
 * Funciones incluidas:
 *  - WhatsApp (Twilio)
 *  - GPT‑4o + Perplexity (fallback para info externa)
 *  - ElevenLabs TTS (audio)
 *  - Google Sheets (registro y memoria)
 *  - Google Calendar (turnos con verificación de disponibilidad)
 *  - Personalización por cliente (nombre, profesión, días/horarios)
 *  - Parser simple ES para "día + hora" o "dd/mm hh:mm" / "YYYY-MM-DD HH:mm"
 *
 * Requisitos: Node 18+, variables en .env (ver .env.example)
 */

require("dotenv").config();
const express = require("express");
const bodyParser = require("body-parser");
const fs = require("fs");
const path = require("path");
const axios = require("axios");
const { v4: uuidv4 } = require("uuid");
const twilio = require("twilio");
const { google } = require("googleapis");

// =========================================================
// CONFIGURACIÓN GENERAL (.env)
// =========================================================
const {
  PORT = 3000,
  PUBLIC_URL,
  OPENAI_API_KEY,
  PERPLEXITY_API_KEY,
  ELEVENLABS_API_KEY,
  ELEVENLABS_VOICE_ID = "21m00Tcm4TlvDq8ikWAM",
  ACCOUNT_SID,
  AUTH_TOKEN,
  WHATSAPP_FROM,
  GOOGLE_SHEETS_ID,
  GOOGLE_SERVICE_ACCOUNT,
  GOOGLE_CALENDAR_ID
} = process.env;

// Advertencias mínimas
if (!PUBLIC_URL) console.warn("⚠️ Falta PUBLIC_URL en .env (necesario para servir audios a WhatsApp).");
if (!OPENAI_API_KEY) console.warn("⚠️ Falta OPENAI_API_KEY.");
if (!PERPLEXITY_API_KEY) console.warn("⚠️ Falta PERPLEXITY_API_KEY (búsquedas externas).");
if (!ELEVENLABS_API_KEY) console.warn("⚠️ Falta ELEVENLABS_API_KEY (TTS).");
if (!ACCOUNT_SID || !AUTH_TOKEN || !WHATSAPP_FROM) console.warn("⚠️ Falta Twilio (ACCOUNT_SID, AUTH_TOKEN, WHATSAPP_FROM).");
if (!GOOGLE_SHEETS_ID) console.warn("⚠️ Falta GOOGLE_SHEETS_ID.");
if (!GOOGLE_SERVICE_ACCOUNT) console.warn("⚠️ Falta GOOGLE_SERVICE_ACCOUNT (JSON en una línea).");
if (!GOOGLE_CALENDAR_ID) console.warn("⚠️ Falta GOOGLE_CALENDAR_ID (Calendar compartido con la Service Account).");

// =========================================================
// CONFIGURACIÓN PERSONALIZADA POR CLIENTE
// (Cambiar estos valores para cada profesional)
// =========================================================
const CLIENT_NAME = process.env.CLIENT_NAME || "Dr. Pérez";
const PROFESION = process.env.PROFESION || "médico clínico";
// Días habilitados (minúsculas): "lunes","martes","miércoles","jueves","viernes","sábado","domingo"
const TURNOS_DIAS = (process.env.TURNOS_DIAS || "lunes,martes,miércoles,viernes")
  .split(",").map(s => s.trim().toLowerCase());
const HORARIO_INICIO = process.env.HORARIO_INICIO || "08:00"; // HH:MM 24h
const HORARIO_FIN = process.env.HORARIO_FIN || "12:00";       // HH:MM 24h
const SLOT_MINUTOS = parseInt(process.env.SLOT_MINUTOS || "30", 10); // duracion turno
const TIMEZONE = process.env.TIMEZONE || "America/Argentina/Buenos_Aires"; // TZ lógica (info mensajes)
const TZ_OFFSET = process.env.TZ_OFFSET || "-03:00"; // desplazamiento para construir ISO locales

// Mensajes automáticos
const MSG_BIENVENIDA = `Hola 👋 soy MACLA‑IA, asistente virtual de ${CLIENT_NAME}, ${PROFESION}.`;
const MSG_HORARIOS = `Los turnos disponibles son los días ${TURNOS_DIAS.join(", ")} de ${HORARIO_INICIO} a ${HORARIO_FIN} hs.`;
const MSG_COMO_PEDIR = `Escribí por ejemplo: "Quiero turno martes 10:30" o "Turno 08/10 11:00".`;

// =========================================================
// APP & STATIC
// =========================================================
const app = express();
app.use(bodyParser.urlencoded({ extended: false }));
app.use(bodyParser.json());

// Static para audios TTS
const PUBLIC_DIR = path.join(__dirname, "public");
const TTS_DIR = path.join(PUBLIC_DIR, "tts");
if (!fs.existsSync(PUBLIC_DIR)) fs.mkdirSync(PUBLIC_DIR);
if (!fs.existsSync(TTS_DIR)) fs.mkdirSync(TTS_DIR);
app.use("/public", express.static(PUBLIC_DIR));

// =========================================================
// Twilio
// =========================================================
const twilioClient = (ACCOUNT_SID && AUTH_TOKEN) ? twilio(ACCOUNT_SID, AUTH_TOKEN) : null;
async function sendWhatsapp(to, bodyText, mediaUrl) {
  if (!twilioClient) {
    console.warn("⚠️ Twilio no configurado. Mensaje NO enviado.");
    return;
  }
  const payload = {
    from: WHATSAPP_FROM,
    to,
    body: bodyText
  };
  if (mediaUrl) payload.mediaUrl = [mediaUrl];

  await twilioClient.messages.create(payload);
}
const wait = (ms) => new Promise(r => setTimeout(r, ms));

// =========================================================
// Google APIs (Sheets + Calendar) con Service Account
// =========================================================
let sheets = null;
let calendar = null;
try {
  const sa = JSON.parse(GOOGLE_SERVICE_ACCOUNT || "{}");
  const jwtSheets = new google.auth.JWT(
    sa.client_email, null, sa.private_key, ["https://www.googleapis.com/auth/spreadsheets"]
  );
  sheets = google.sheets({ version: "v4", auth: jwtSheets });
  console.log("✅ Google Sheets listo (Service Account).");

  const jwtCal = new google.auth.JWT(
    sa.client_email, null, sa.private_key, ["https://www.googleapis.com/auth/calendar"]
  );
  calendar = google.calendar({ version: "v3", auth: jwtCal });
  console.log("✅ Google Calendar listo (Service Account).");
} catch (e) {
  console.error("❌ Error iniciando Google APIs:", e.message);
}

async function appendToSheet(values) {
  if (!sheets || !GOOGLE_SHEETS_ID) return;
  try {
    await sheets.spreadsheets.values.append({
      spreadsheetId: GOOGLE_SHEETS_ID,
      range: "Mensajes WhatsApp Asistente!A:G",
      valueInputOption: "USER_ENTERED",
      requestBody: { values: [values] }
    });
  } catch (e) {
    console.error("❌ Error appendToSheet:", e.response?.data || e.message);
  }
}
async function updateMemorySheet(phone, conversation) {
  if (!sheets || !GOOGLE_SHEETS_ID) return;
  try {
    await sheets.spreadsheets.values.append({
      spreadsheetId: GOOGLE_SHEETS_ID,
      range: "Memoria Asistente!A:B",
      valueInputOption: "RAW",
      requestBody: { values: [[phone, conversation]] }
    });
  } catch (e) {
    console.error("❌ Error updateMemorySheet:", e.response?.data || e.message);
  }
}

// =========================================================
/** GPT‑4o + Perplexity (fallback) */
// =========================================================
async function gpt4oAnswer(userText) {
  const sys = `Eres un asistente amable y útil que responde SIEMPRE en español.
- Si la pregunta requiere información externa o actualizada (clima, noticias, resultados, datos específicos), NO inventes: responde exactamente "BUSCAR_PERPLEXITY".
- Si puedes responder con tu conocimiento general, responde normalmente con una respuesta breve, clara y útil.`;

  const body = {
    model: "gpt-4o",
    messages: [
      { role: "system", content: sys },
      { role: "user", content: userText }
    ],
    temperature: 0.6,
  };

  const res = await axios.post("https://api.openai.com/v1/chat/completions", body, {
    headers: {
      "Authorization": `Bearer ${OPENAI_API_KEY}`,
      "Content-Type": "application/json"
    },
    timeout: 30000
  });

  const content = res.data.choices?.[0]?.message?.content?.trim() || "";
  return content;
}
async function perplexityAnswer(userText) {
  const body = {
    model: "llama-3-sonar-large-32k-online",
    messages: [
      { role: "system", content: "Eres un asistente que busca información actualizada y responde en español de forma breve y clara." },
      { role: "user", content: userText }
    ]
  };

  const res = await axios.post("https://api.perplexity.ai/chat/completions", body, {
    headers: {
      "Authorization": `Bearer ${PERPLEXITY_API_KEY}`,
      "Content-Type": "application/json"
    },
    timeout: 45000
  });

  const msg = res.data.choices?.[0]?.message?.content;
  if (Array.isArray(msg)) return msg.map(m => (m.text || m.content || "")).join("\n") || "No pude obtener una respuesta.";
  return msg || "No pude obtener una respuesta.";
}

// =========================================================
// ElevenLabs TTS
// =========================================================
async function ttsElevenLabs(text) {
  try {
    const url = `https://api.elevenlabs.io/v1/text-to-speech/${ELEVENLABS_VOICE_ID}`;
    const resp = await axios.post(url, {
      text,
      model_id: "eleven_monolingual_v1",
      voice_settings: { stability: 0.4, similarity_boost: 0.8 }
    }, {
      headers: {
        "xi-api-key": ELEVENLABS_API_KEY,
        "Content-Type": "application/json",
        "Accept": "audio/mpeg"
      },
      responseType: "arraybuffer",
      timeout: 45000
    });

    const id = uuidv4();
    const fn = path.join(TTS_DIR, `${id}.mp3`);
    fs.writeFileSync(fn, resp.data);
    const publicUrl = `${PUBLIC_URL}/public/tts/${id}.mp3`;
    return publicUrl;
  } catch (e) {
    console.error("❌ Error TTS ElevenLabs:", e.response?.data || e.message);
    return null;
  }
}

// =========================================================
// Utilidades de fecha/hora (parser simple ES)
// =========================================================
const DIAS = ["domingo","lunes","martes","miércoles","jueves","viernes","sábado"];
const DIAS_IDX = Object.fromEntries(DIAS.map((d,i)=>[d,i]));

function parseTimeHHMM(str) {
  const m = str.match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return null;
  const hh = parseInt(m[1],10), mm = parseInt(m[2],10);
  if (hh<0||hh>23||mm<0||mm>59) return null;
  return {hh,mm};
}
function nextDateForWeekday(targetIdx, now=new Date()) {
  const d = new Date(now);
  const diff = (targetIdx - d.getDay() + 7) % 7;
  d.setDate(d.getDate() + diff + (diff===0 ? 7 : 0)); // próxima ocurrencia (si hoy es ese día, pasa a la semana siguiente)
  d.setHours(0,0,0,0);
  return d;
}
function parseDateTimeEs(text) {
  // Retorna { start: Date, end: Date } o null
  const t = text.trim().toLowerCase()
    .replaceAll("hs","").replaceAll(" horas","").replaceAll(" a las "," ").replaceAll(" a "," ")
    .replaceAll("quiero turno","").replaceAll("turno","").replaceAll("para","").trim();

  // 1) YYYY-MM-DD HH:MM
  let m = t.match(/(\d{4})-(\d{2})-(\d{2})\s+(\d{1,2}):(\d{2})/);
  if (m) {
    const [_,Y,MM,D,hh,mm] = m;
    const start = new Date(`${Y}-${MM}-${D}T${hh.padStart(2,"0")}:${mm}:00${TZ_OFFSET}`);
    const end = new Date(start.getTime() + SLOT_MINUTOS*60000);
    return { start, end };
  }

  // 2) dd/mm HH:MM (año actual)
  m = t.match(/(\d{1,2})\/(\d{1,2})\s+(\d{1,2}):(\d{2})/);
  if (m) {
    const now = new Date();
    const Y = now.getFullYear();
    const D = m[1].padStart(2,"0"), MM = m[2].padStart(2,"0");
    const hh = m[3].padStart(2,"0"), mm = m[4];
    const start = new Date(`${Y}-${MM}-${D}T${hh}:${mm}:00${TZ_OFFSET}`);
    const end = new Date(start.getTime() + SLOT_MINUTOS*60000);
    return { start, end };
  }

  // 3) "martes 10:30" / "miércoles 9:00"
  const diaRegex = new RegExp(`\\b(${DIAS.join("|")})\\b\\s*(?:a\\s*las\\s*)?(\\d{1,2}:\\d{2})`,"i");
  m = t.match(diaRegex);
  if (m) {
    const dayName = m[1].toLowerCase();
    const tm = parseTimeHHMM(m[2]);
    if (!tm) return null;
    const targetIdx = DIAS_IDX[dayName];
    const base = nextDateForWeekday(targetIdx);
    base.setHours(tm.hh, tm.mm, 0, 0);
    const start = base;
    const end = new Date(start.getTime() + SLOT_MINUTOS*60000);
    return { start, end };
  }

  // 4) "hoy 10:00" o "mañana 11:30"
  m = t.match(/\b(hoy|mañana)\b.*?(\d{1,2}):(\d{2})/);
  if (m) {
    const now = new Date();
    let base = new Date(now);
    if (m[1] === "mañana") base.setDate(base.getDate()+1);
    base.setHours(parseInt(m[2],10), parseInt(m[3],10), 0, 0);
    const start = new Date(base.getTime());
    const end = new Date(start.getTime() + SLOT_MINUTOS*60000);
    return { start, end };
  }

  return null;
}
function esDiaHabil(dateObj) {
  const dia = DIAS[dateObj.getDay()];
  return TURNOS_DIAS.includes(dia);
}
function dentroDeHorario(dateObj) {
  const [hiH,hiM] = HORARIO_INICIO.split(":").map(n=>parseInt(n,10));
  const [hfH,hfM] = HORARIO_FIN.split(":").map(n=>parseInt(n,10));
  const minutes = dateObj.getHours()*60 + dateObj.getMinutes();
  const minStart = hiH*60 + hiM;
  const minEnd = hfH*60 + hfM;
  return minutes >= minStart && minutes < minEnd;
}

// =========================================================
// Calendar: disponibilidad y creación
// =========================================================
async function hayDisponibilidad(start, end) {
  if (!calendar) return false;
  try {
    const fb = await calendar.freebusy.query({
      requestBody: {
        timeMin: start.toISOString(),
        timeMax: end.toISOString(),
        items: [{ id: GOOGLE_CALENDAR_ID }],
        timeZone: TIMEZONE
      }
    });
    const busy = fb.data.calendars?.[GOOGLE_CALENDAR_ID]?.busy || [];
    return busy.length === 0;
  } catch (e) {
    console.error("❌ Error freebusy:", e.response?.data || e.message);
    return false;
  }
}
async function crearEvento(summary, description, start, end, attendeePhone, attendeeName) {
  try {
    const event = {
      summary,
      description,
      start: { dateTime: start.toISOString(), timeZone: TIMEZONE },
      end: { dateTime: end.toISOString(), timeZone: TIMEZONE }
    };
    if (attendeePhone || attendeeName) {
      event.attendees = [{ displayName: attendeeName || "Paciente", comment: attendeePhone || "" }];
    }
    const ins = await calendar.events.insert({ calendarId: GOOGLE_CALENDAR_ID, requestBody: event });
    return ins.data;
  } catch (e) {
    console.error("❌ Error creando evento:", e.response?.data || e.message);
    return null;
  }
}

// =========================================================
// Webhook WhatsApp
// =========================================================
app.post("/webhook/whatsapp", async (req, res) => {
  try {
    const body = req.body || req.query || {};
    const userText = (body.Body || "").trim();
    const from = body.From || "";
    const profileName = body.ProfileName || "Paciente";

    console.log("📩 WhatsApp IN:", { from, profileName, userText });

    // 0) Saludo + info de horarios ante "hola"/"turno(s)"
    if (/^(hola|buenas|turno|turnos)$/i.test(userText)) {
      await sendWhatsapp(from, `${MSG_BIENVENIDA}\n${MSG_HORARIOS}`);
      await wait(800);
      await sendWhatsapp(from, MSG_COMO_PEDIR);
      return res.status(200).send("OK");
    }

    // 1) Intento de parsear fecha/hora de turno
    const parsed = parseDateTimeEs(userText);
    if (parsed) {
      const { start, end } = parsed;

      // Validaciones de negocio
      if (!esDiaHabil(start)) {
        await sendWhatsapp(from, `⛔ ${CLIENT_NAME} atiende solo los días ${TURNOS_DIAS.join(", ")}.`);
        return res.status(200).send("OK");
      }
      if (!dentroDeHorario(start) || !dentroDeHorario(new Date(end.getTime()-1))) {
        await sendWhatsapp(from, `⛔ Horario fuera de agenda. Horario disponible: ${HORARIO_INICIO} a ${HORARIO_FIN} hs.`);
        return res.status(200).send("OK");
      }

      // Ver disponibilidad y reservar
      const libre = await hayDisponibilidad(start, end);
      if (!libre) {
        await sendWhatsapp(from, `❌ Ese horario ya está ocupado. Probá con otro dentro de ${HORARIO_INICIO}–${HORARIO_FIN} hs en ${TURNOS_DIAS.join(", ")}.`);
        return res.status(200).send("OK");
      }

      // Crear evento
      const titulo = `Turno ${CLIENT_NAME}`;
      const desc = `Reservado por WhatsApp. Paciente: ${profileName} (${from}).`;
      const ev = await crearEvento(titulo, desc, start, end, from, profileName);
      if (ev) {
        const hh = String(start.getHours()).padStart(2,"0");
        const mm = String(start.getMinutes()).padStart(2,"0");
        const dia = DIAS[start.getDay()];
        const fecha = `${start.getDate().toString().padStart(2,"0")}/${(start.getMonth()+1).toString().padStart(2,"0")}/${start.getFullYear()}`;
        const okMsg = `✅ Listo, te agendé el turno el **${dia} ${fecha} a las ${hh}:${mm}** con ${CLIENT_NAME}.`;

        // Enviar texto + audio
        let audioUrl = null;
        try { audioUrl = await ttsElevenLabs(okMsg); } catch {}
        await sendWhatsapp(from, okMsg, audioUrl);

        // Log a Sheets
        try {
          const nowISO = new Date().toISOString();
          await appendToSheet([ nowISO, profileName, from, userText, okMsg, fecha, `${hh}:${mm}` ]);
          await updateMemorySheet(from, `U: ${userText}\nIA: ${okMsg}`);
        } catch {}

        return res.status(200).send("OK");
      } else {
        await sendWhatsapp(from, "⚠️ No pude crear el turno en el calendario. Intentá nuevamente en unos minutos.");
        return res.status(200).send("OK");
      }
    }

    // 2) Si no es un pedido de turno, responder normal con IA
    let answer = await gpt4oAnswer(userText);
    if (/BUSCAR_PERPLEXITY/i.test(answer)) {
      answer = await perplexityAnswer(userText);
    }

    let audioUrl = null;
    try { audioUrl = await ttsElevenLabs(answer); } catch {}
    await sendWhatsapp(from, answer || "No tengo una respuesta en este momento.", audioUrl);

    // Log
    try {
      const nowISO = new Date().toISOString();
      await appendToSheet([ nowISO, profileName, from, userText, answer ]);
      await updateMemorySheet(from, `U: ${userText}\nIA: ${answer}`);
    } catch {}

    res.status(200).send("OK");
  } catch (err) {
    console.error("❌ Error webhook:", err);
    res.status(200).send("OK");
  }
});

// Healthcheck
app.get("/", (req, res) => {
  res.send("MACLA‑IA Profesional (turnos + IA) ✅");
});
app.listen(PORT, () => {
  console.log(`🚀 Server escuchando en :${PORT}`);
});
