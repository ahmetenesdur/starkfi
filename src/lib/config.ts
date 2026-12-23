import envPaths from "env-paths";

const paths = envPaths("starkfi");

export const DATA_DIR = paths.data;
export const CONFIG_DIR = paths.config;
