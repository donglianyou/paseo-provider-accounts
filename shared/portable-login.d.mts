export const portableLoginProgram: string;
export function portableLoginEntry(id: string, label: string, login: string): {
  extends: "acp"; enabled: true; label: string; command: string[]; env: Record<string,string>;
};
