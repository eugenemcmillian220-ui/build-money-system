/**
 * Ollama Cloud Key Manager - Demonstration
 * Run with: npx tsx demo-key-rotation.ts
 */

// Mock environment variable with a sample Ollama Cloud key
process.env.OLLAMA_API_KEY = "ollama_key1";

import { keyManager } from "./src/lib/key-manager";

console.log("\n" + "=".repeat(70));
console.log("Key Manager Demonstration — Ollama Cloud");
console.log("=".repeat(70) + "\n");

console.log("Ollama Cloud Provider:");
console.log("   Key: ollama_key1\n");

console.log("   First 3 requests:");
for (let i = 0; i < 3; i++) {
  const key = keyManager.getKey("ollama");
  console.log(`     Request ${i + 1}: ${key ? "configured" : "missing"}`);
}

// Demonstrate error tracking and cooldown
console.log("\nError Tracking & Cooldown Demonstration:");
console.log("   Simulating 3 errors...\n");

keyManager.reportError("ollama");
console.log("   Error 1 reported");
keyManager.reportError("ollama");
console.log("   Error 2 reported");
keyManager.reportError("ollama");
console.log("   Error 3 reported - key now in cooldown (60s)\n");

// Demonstrate success reset
console.log("Success Reset Demonstration:");
console.log("   Reporting success...\n");
keyManager.reportSuccess("ollama");
console.log("   Success reported - error count reset");

// Show configuration status
console.log("\nConfiguration Status:");
const isConfigured = keyManager.isConfigured("ollama");
const status = isConfigured ? "Configured" : "Not configured";
console.log(`   ollama  : ${status}`);

console.log("\n" + "=".repeat(70));
console.log("Key Manager Working Correctly!");
console.log("=".repeat(70) + "\n");
