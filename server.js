import express from "express";
import OpenAI from "openai";
import { rateLimit } from "express-rate-limit";

const app = express();
const port = process.env.PORT || 3000;
const client = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });

app.use(express.json({ limit: "1mb" }));
app.use(express.static("public"));

// Evita que el endpoint público consuma la cuota de API sin límite.
app.use("/api/", rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 8,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  message: { error: "Se alcanzó el límite temporal de solicitudes. Espera unos minutos e inténtalo de nuevo." }
}));

app.post("/api/comments", async (req, res) => {
  try {
    const { prompt, text } = req.body || {};
    if (typeof prompt !== "string" || typeof text !== "string") {
      return res.status(400).json({ error: "Falta el texto de la guía o las instrucciones." });
    }
    if (text.trim().length < 200) {
      return res.status(400).json({ error: "Pega el texto completo de la guía (al menos 200 caracteres)." });
    }
    if (text.length > 40000) {
      return res.status(413).json({ error: "El texto es demasiado largo. Pega una parte más corta de la guía." });
    }

    const response = await client.responses.create({
      model: process.env.OPENAI_MODEL || "gpt-6.1-sol",
      instructions: prompt,
      input: "Prepara los comentarios basándote únicamente en el siguiente material. No inventes referencias ni contenido.\n\nTEXTO DE LA GUÍA:\n" + text
    });
    return res.json({ text: response.output_text || "" });
  } catch (error) {
    console.error("Error al generar comentarios:", error?.status || error?.message || "unknown");
    const status = error?.status === 401 ? 503 : (error?.status === 429 ? 429 : 500);
    const message = error?.status === 401
      ? "El servidor no tiene una clave API válida. Revisa la configuración del administrador."
      : error?.status === 429
        ? "Se alcanzó temporalmente el límite de solicitudes. Espera un momento e inténtalo de nuevo."
        : "No se pudieron generar los comentarios. Comprueba la configuración del servidor e inténtalo de nuevo.";
    return res.status(status).json({ error: message });
  }
});

app.listen(port, () => console.log(`Comentarios disponible en el puerto ${port}`));
