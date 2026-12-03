import { useEffect, useState } from "react";
import { Text } from "ink";
import { crop } from "./terminal-view.js";

const frames = ["◐", "◓", "◑", "◒"];
const labels: Record<string, string[]> = {
  Thinking: ["Thinking", "Considering next steps", "Waiting for the model"],
  Running: ["Running command", "Waiting for command output"],
  Exploring: ["Exploring", "Reading the workspace"],
  "Scanning storage": ["Scanning storage", "Checking file sizes"],
};

export function Activity({ phase, width, color }: { phase: string; width: number; color: string }) {
  const [frame, setFrame] = useState(0);
  useEffect(() => {
    const timer = setInterval(() => setFrame((value) => value + 1), 125);
    return () => clearInterval(timer);
  }, []);
  const options = labels[phase] ?? [phase];
  const label = options[Math.floor(frame / 22) % options.length];
  return <Text color={color}>{crop(`${frames[frame % frames.length]} ${label}${".".repeat(1 + Math.floor(frame / 4) % 3)}`, width)}</Text>;
}
