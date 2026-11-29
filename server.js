
import express from "express";
import { rateLimit } from "express-rate-limit";

const app = express();
app.set("trust proxy", 1);

const port = process.env.PORT || 3000;

app.use(express.json({ limit: "1mb" }));
app.use(express.static("public"));

app.use("/api/", rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 8,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  message: {
    error: "Se alcanzó el límite temporal. Espera unos minutos."
  }
}));

app.post("/api/comments", async (req, res) => {
  let controller;

  try {
    const { prompt, text } = req.body || {};

    if (typeof prompt !== "string" || typeof text !== "string") {
      return res.status(400).json({
        error: "Falta el texto de la guía o las instrucciones."
      });
    }

    if (text.trim().length < 200) {
      return res.status(400).json({
        error: "Pega al menos 200 caracteres."
      });
    }

    if (text.length > 40000) {
      return res.status(413).json({
        error: "El texto es demasiado largo."
      });
    }

    const accountId = process.env.CLOUDFLARE_ACCOUNT_ID;
    const apiToken = process.env.CLOUDFLARE_API_TOKEN;
    const model = process.env.CLOUDFLARE_MODEL || "@cf/openai/gpt-oss-20b";

    if (!accountId || !apiToken) {
      return res.status(503).json({
        error: "Falta configurar Cloudflare en el servidor."
      });
    }

    const endpoint =
      `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/v1/chat/completions`;

    controller = new AbortController();

    res.on("close", () => {
      if (!res.writableEnded) {
        controller.abort();
      }
    });

    const response = await fetch(endpoint, {
      method: "POST",
      signal: controller.signal,
      headers: {
        "Authorization": `Bearer ${apiToken}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        model,
        messages: [
          {
            role: "system",
            content: prompt
          },
          {
            role: "user",
            content:
              "Prepara los comentarios basándote únicamente en este material. " +
              "No inventes referencias ni contenido.\n\n" +
              "TEXTO DE LA GUÍA:\n" + text
          }
        ],
        max_tokens: 8192,
        temperature: 0.4,
        stream: true
      })
    });

    if (!response.ok) {
      const errorBody = await response.text().catch(() => "");

      console.error(
        "Cloudflare AI error:",
        response.status,
        errorBody.slice(0, 500)
      );

      const status =
        response.status === 401 || response.status === 403 ? 503 :
        response.status === 429 ? 429 : 502;

      const message = status === 503
        ? "Revisa la autenticación y los permisos de Cloudflare."
        : status === 429
          ? "Se alcanzó el límite de uso de la IA. Inténtalo más tarde."
          : "Cloudflare no pudo generar la respuesta.";

      return res.status(status).json({ error: message });
    }

    if (!response.body) {
      throw new Error("Cloudflare no entregó una respuesta.");
    }

    // Desde aquí la respuesta se envía en tiempo real.
    res.status(200);
    res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
    res.setHeader("Cache-Control", "no-cache, no-transform");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("X-Accel-Buffering", "no");
    res.flushHeaders();

    const reader = response.body.getReader();
    const decoder = new TextDecoder();

    let buffer = "";
    let receivedText = false;

    function processLine(line) {
      const trimmed = line.trim();

      if (!trimmed.startsWith("data:")) return;

      const data = trimmed.slice(5).trim();

      if (!data || data === "[DONE]") return;

      try {
        const chunk = JSON.parse(data);
        const choice = chunk.choices?.[0];

        // Solo enviamos el texto final, no el razonamiento interno.
        const content =
          choice?.delta?.content ??
          choice?.message?.content;

        if (typeof content === "string" && content.length > 0) {
          receivedText = true;

          res.write(
            `data: ${JSON.stringify({ text: content })}\n\n`
          );
        }
      } catch {
        // Ignorar fragmentos incompletos.
      }
    }

    while (true) {
      const { value, done } = await reader.read();

      if (done) break;

      buffer += decoder.decode(value, { stream: true });

      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() || "";

      for (const line of lines) {
        processLine(line);
      }
    }

    buffer += decoder.decode();

    if (buffer.trim()) {
      processLine(buffer);
    }

    if (!receivedText) {
      throw new Error("La IA terminó sin entregar texto.");
    }

    res.write("data: [DONE]\n\n");
    res.end();

  } catch (error) {
    if (error?.name === "AbortError") {
      return;
    }

    console.error(
      "Error al generar comentarios:",
      error?.message || "unknown"
    );

    if (res.headersSent) {
      if (!res.destroyed) {
        res.write(
          `event: error\ndata: ${JSON.stringify({
            error: "La generación se interrumpió. Inténtalo otra vez."
          })}\n\n`
        );
        res.end();
      }
    } else if (!res.destroyed) {
      res.status(500).json({
        error: "No se pudieron generar los comentarios."
      });
    }
  }
});

app.listen(port, () => {
  console.log(`Comentarios disponible en el puerto ${port}`);
});
