/** The setup owner reports only these fixed messages to the local settings screen. */
export const preparationMessages = {
  check: "Checking the current sandbox installation.",
  update: "Updating the helper in the existing sandbox.",
  lima_tools: "Checking the managed Lima tools on this Mac.",
  lima_download: "Downloading the pinned Lima release.",
  lima_extract: "Installing the verified Lima tools.",
  lima_configure: "Preparing the private Lima VM configuration.",
  lima_create: "Creating the private Lima VM.",
  lima_start: "Starting the private Lima VM and preparing its sandbox tools. First-time setup may download the Linux image.",
  wsl_check: "Checking WSL 2 and the private sandbox distribution.",
  wsl_download: "Downloading the Linux image for the WSL sandbox.",
  wsl_image: "Preparing the verified Linux image for import.",
  wsl_import: "Importing the private sandbox distribution into WSL 2.",
  wsl_start: "Starting or checking the private WSL sandbox.",
  wsl_install: "Installing sandbox tools inside the WSL distribution.",
  linux_install: "Installing Linux sandbox tools and preparing bounded storage. Your system may ask for authorization.",
  verify: "Verifying the sandbox tools, resource limits and isolation.",
} as const;

export type ReportPreparation = (phase: keyof typeof preparationMessages) => void;
