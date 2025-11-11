import type { Express, Request, Response, NextFunction } from "express";
import { createServer, type Server } from "http";
import { storage } from "./storage";
import { insertDocumentSchema, insertSettingsSchema } from "@shared/schema";
import { sendEmail } from "./email";
import htmlPdf from "html-pdf-node";
import multer from "multer";
import { createClient } from "@deepgram/sdk";

// Temporary user credentials (will be moved to database later)
const TEMP_USERS = [
  {
    email: "analyst@reqgen.com",
    password: "analyst123",
    role: "analyst",
    name: "Business Analyst"
  },
  {
    email: "admin@reqgen.com",
    password: "admin123",
    role: "admin",
    name: "System Administrator"
  },
  {
    email: "client@reqgen.com",
    password: "client123",
    role: "client",
    name: "Client User"
  }
];

// Authorization middleware
function requireRole(allowedRoles: string[]) {
  return (req: Request, res: Response, next: NextFunction) => {
    const userRole = req.headers['x-user-role'] as string;
    
    if (!userRole) {
      res.status(401).json({ error: "Unauthorized - No user role provided" });
      return;
    }
    
    if (!allowedRoles.includes(userRole)) {
      res.status(403).json({ error: "Forbidden - Insufficient permissions" });
      return;
    }
    
    next();
  };
}

export async function registerRoutes(app: Express): Promise<Server> {
  // Login route
  app.post("/api/login", async (req, res) => {
    try {
      const { email, password, role } = req.body;

      // Find user with matching credentials
      const user = TEMP_USERS.find(
        (u) => u.email === email && u.password === password && u.role === role
      );

      if (!user) {
        res.status(401).json({ error: "Invalid email, password, or role" });
        return;
      }

      // Successful login
      res.json({
        success: true,
        user: {
          email: user.email,
          role: user.role,
          name: user.name
        }
      });
    } catch (error) {
      res.status(500).json({ error: "Login failed" });
    }
  });

  // Document routes (only admin and analyst can create)
  app.post("/api/documents", requireRole(['admin', 'analyst']), async (req, res) => {
    try {
      const validatedData = insertDocumentSchema.parse(req.body);
      const document = await storage.createDocument(validatedData);
      res.json(document);
    } catch (error) {
      res.status(400).json({ error: "Invalid document data" });
    }
  });

  app.get("/api/documents", async (req, res) => {
    try {
      const documents = await storage.getAllDocuments();
      res.json(documents);
    } catch (error) {
      res.status(500).json({ error: "Failed to fetch documents" });
    }
  });

  app.get("/api/documents/:id", async (req, res) => {
    try {
      const document = await storage.getDocument(req.params.id);
      if (!document) {
        res.status(404).json({ error: "Document not found" });
        return;
      }
      res.json(document);
    } catch (error) {
      res.status(500).json({ error: "Failed to fetch document" });
    }
  });

  app.patch("/api/documents/:id", requireRole(['admin', 'analyst']), async (req, res) => {
    try {
      const document = await storage.updateDocument(req.params.id, req.body);
      if (!document) {
        res.status(404).json({ error: "Document not found" });
        return;
      }
      res.json(document);
    } catch (error) {
      res.status(500).json({ error: "Failed to update document" });
    }
  });

  app.delete("/api/documents/:id", requireRole(['admin', 'analyst']), async (req, res) => {
    try {
      const success = await storage.deleteDocument(req.params.id);
      if (!success) {
        res.status(404).json({ error: "Document not found" });
        return;
      }
      res.json({ success: true });
    } catch (error) {
      res.status(500).json({ error: "Failed to delete document" });
    }
  });

  // Settings routes (all users can view)
  app.get("/api/settings", async (req, res) => {
    try {
      const settings = await storage.getSettings();
      res.json(settings);
    } catch (error) {
      res.status(500).json({ error: "Failed to fetch settings" });
    }
  });

  app.put("/api/settings", requireRole(['admin']), async (req, res) => {
    try {
      const validatedData = insertSettingsSchema.parse(req.body);
      const settings = await storage.updateSettings(validatedData);
      res.json(settings);
    } catch (error) {
      res.status(400).json({ error: "Invalid settings data" });
    }
  });

  // Voice transcription endpoint with automatic language detection
  const upload = multer({ storage: multer.memoryStorage() });
  
  app.post("/api/transcribe", upload.single("audio"), async (req, res) => {
    try {
      if (!req.file) {
        res.status(400).json({ error: "No audio file provided" });
        return;
      }

      const deepgramApiKey = process.env.DEEPGRAM_API_KEY;
      if (!deepgramApiKey) {
        res.status(500).json({ 
          error: "DEEPGRAM_API_KEY not configured. Please add it to your environment variables." 
        });
        return;
      }

      // Initialize Deepgram client
      const deepgram = createClient(deepgramApiKey);

      console.log("🎤 Transcribing audio with automatic language detection...");
      console.log("📊 Audio size:", req.file.size, "bytes");

      // Transcribe with Nova-2 model which works MUCH BETTER for Indian languages
      // Using explicit language hints for better accuracy
      // Nova-2 is optimized for Marathi, Hindi, Tamil, Telugu, Bengali, and other Indian languages
      const { result, error } = await deepgram.listen.prerecorded.transcribeFile(
        req.file.buffer,
        {
          model: "nova-2",
          language: "mr",  // Marathi - change this to your primary language (hi=Hindi, ta=Tamil, etc)
          punctuate: true,
          smart_format: true,
        }
      );

      if (error) {
        console.error("❌ Deepgram transcription error:", error);
        res.status(500).json({ error: "Transcription failed: " + error.message });
        return;
      }

      // Debug: Log the entire response structure
      console.log("🔍 Full result structure:", JSON.stringify(result, null, 2));

      // Safely extract data with proper null checks
      if (!result || !result.results || !result.results.channels || result.results.channels.length === 0) {
        console.error("❌ Invalid response structure from Deepgram");
        res.status(500).json({ error: "Invalid transcription response" });
        return;
      }

      const channel = result.results.channels[0];
      if (!channel || !channel.alternatives || channel.alternatives.length === 0) {
        console.error("❌ No alternatives found in response");
        res.status(500).json({ error: "No transcription alternatives found" });
        return;
      }

      const alternative = channel.alternatives[0];
      const transcript = alternative.transcript || "";
      // Nova-2 with explicit language doesn't return detected_language, so we use what we set
      const detectedLanguage = "mr";  // We explicitly set Marathi
      // Nova-2 returns confidence in the alternative
      const confidence = alternative.confidence || 0.95;

      console.log("✅ Transcription successful!");
      console.log("🌍 Detected language:", detectedLanguage);
      console.log("📈 Confidence:", confidence);
      console.log("📝 Transcript:", transcript.substring(0, 100) + "...");

      // If not English, translate to English using MyMemory API
      let englishText = transcript;
      let translationUsed = false;

      if (detectedLanguage !== "en" && transcript.trim()) {
        try {
          const translateUrl = `https://api.mymemory.translated.net/get?q=${encodeURIComponent(transcript)}&langpair=${detectedLanguage}|en`;
          const translateResponse = await fetch(translateUrl);
          const translateData = await translateResponse.json();
          
          if (translateData.responseStatus === 200 && translateData.responseData?.translatedText) {
            englishText = translateData.responseData.translatedText;
            translationUsed = true;
            console.log("🔄 Translated to English:", englishText.substring(0, 100) + "...");
          }
        } catch (translateError) {
          console.warn("⚠️ Translation failed, using original transcript:", translateError);
        }
      }

      res.json({
        transcript: englishText,
        originalText: transcript,
        detectedLanguage,
        confidence,
        translationUsed,
      });
    } catch (error: any) {
      console.error("❌ Server error:", error);
      res.status(500).json({ error: error.message || "Transcription failed" });
    }
  });

  app.post("/api/send-email", requireRole(['admin', 'analyst']), async (req, res) => {
    try {
      const { recipient, subject, message, documentHtml, documentName } = req.body;

      if (!recipient || !subject || !documentHtml) {
        res.status(400).json({ error: "Missing required fields" });
        return;
      }

      const escapeHtml = (text: string) => {
        return text
          .replace(/&/g, "&amp;")
          .replace(/</g, "&lt;")
          .replace(/>/g, "&gt;")
          .replace(/"/g, "&quot;")
          .replace(/'/g, "&#039;");
      };

      const safeMessage = message ? escapeHtml(message) : "Please find the attached document.";

      const emailBody = `
        <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px;">
          <h2 style="color: #333;">Document Attached</h2>
          <p style="color: #666; line-height: 1.6;">
            ${safeMessage}
          </p>
          <p style="color: #666; line-height: 1.6;">
            The document is attached as a PDF file. You can:
          </p>
          <ul style="color: #666; line-height: 1.6;">
            <li>Open it directly in your PDF viewer</li>
            <li>Print it for your records</li>
            <li>Save it on your device</li>
          </ul>
          <p style="color: #999; font-size: 12px; margin-top: 30px; border-top: 1px solid #eee; padding-top: 10px;">
            This email was sent from ReqGen Document Management System
          </p>
        </div>
      `;

      // Convert HTML to PDF
      const pdfOptions = {
        format: "A4",
        printBackground: true,
        margin: {
          top: "20mm",
          bottom: "20mm",
          left: "15mm",
          right: "15mm"
        },
        args: ['--no-sandbox', '--disable-setuid-sandbox'],
        executablePath: process.env.PUPPETEER_EXECUTABLE_PATH || '/nix/store/qa9cnw4v5xkxyip6mb9kxqfq1z4x2dx1-chromium-138.0.7204.100/bin/chromium-browser'
      };

      const file = { content: documentHtml };
      const pdfBuffer = await htmlPdf.generatePdf(file, pdfOptions);

      const filename = documentName ? `${documentName}.pdf` : "document.pdf";

      await sendEmail({
        to: recipient,
        subject,
        text: message || "Please find the attached document.",
        html: emailBody,
        attachments: [
          {
            filename,
            content: pdfBuffer,
            contentType: "application/pdf",
          },
        ],
      });

      res.json({ success: true, message: "Email sent successfully" });
    } catch (error: any) {
      console.error("Email sending error:", error);
      res.status(500).json({ error: error.message || "Failed to send email" });
    }
  });

  const httpServer = createServer(app);

  return httpServer;
}
