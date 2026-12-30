import project from "./project.generated.json";

export const pluginSource = project.repository.replace(/^git\+/, "");
export const clientSource = pluginSource.replace(/\.git$/, "") + "/tree/HEAD/connect";
export const pluginVersion = project.version;
