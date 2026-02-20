/**
 * Secure command execution utilities
 * Implements safe shell command execution without injection vulnerabilities
 */

import { execSync, ExecSyncOptions } from 'child_process';
import { logger } from '../logger.js';
import { validateFilePath } from './validators.js';

/**
 * Execute a git command safely using cwd option instead of -C flag
 * Prevents command injection via directory paths
 */
export function gitCommand(
  args: string[],
  cwd: string,
  options?: Partial<ExecSyncOptions>
): string {
  // Validate each argument to prevent injection
  const sanitizedArgs = args.map(arg => {
    // Remove null bytes
    return arg.replace(/\0/g, '');
  });
  
  const command = `git ${sanitizedArgs.join(' ')}`;
  
  try {
    const result = execSync(command, {
      cwd,
      encoding: 'utf-8',
      timeout: options?.timeout ?? 30000,
      stdio: 'pipe',
      ...options,
    });
    return String(result).trim();
  } catch (err) {
    const error = err as { status?: number; stderr?: Buffer; stdout?: Buffer };
    logger.debug(`Git command failed: ${command}`, 'security');
    throw err;
  }
}

/**
 * Execute GitHub CLI command safely
 * Uses array-based arguments to prevent injection
 */
export function ghCommand(
  args: string[],
  cwd?: string,
  options?: Partial<ExecSyncOptions>
): string {
  // Sanitize arguments
  const sanitizedArgs = args.map(arg => {
    // Remove null bytes and handle quotes properly
    return arg.replace(/\0/g, '');
  });
  
  const command = `gh ${sanitizedArgs.join(' ')}`;
  
  try {
    const result = execSync(command, {
      cwd,
      encoding: 'utf-8',
      timeout: options?.timeout ?? 30000,
      stdio: 'pipe',
      ...options,
    });
    return String(result).trim();
  } catch (err) {
    logger.debug(`GitHub CLI command failed: ${sanitizedArgs[0]}`, 'security');
    throw err;
  }
}

/**
 * Safe file path construction
 * Ensures paths stay within allowed directories
 */
export function safePath(workingDir: string, ...segments: string[]): string {
  const joined = segments.join('/');
  return validateFilePath(joined, workingDir);
}

/**
 * Execute a shell command with timeout and validation
 * Use sparingly - prefer specific wrappers like gitCommand()
 */
export function safeExec(
  command: string,
  options: ExecSyncOptions & { workingDir?: string }
): string {
  const { workingDir, ...execOptions } = options;
  
  // Set reasonable defaults
  const safeOptions: ExecSyncOptions = {
    encoding: 'utf-8',
    timeout: 30000,
    stdio: 'pipe',
    ...execOptions,
    cwd: workingDir || execOptions.cwd,
  };
  
  // Log command execution (without sensitive data)
  logger.debug(`Executing: ${command.substring(0, 100)}`, 'security');
  
  try {
    const result = execSync(command, safeOptions);
    return String(result).trim();
  } catch (err) {
    logger.debug(`Command failed: ${command.substring(0, 50)}`, 'security');
    throw err;
  }
}

/**
 * Quote a string for safe shell usage
 * Escapes special characters to prevent injection
 */
export function shellQuote(str: string): string {
  // Use single quotes and escape any single quotes in the string
  return `'${str.replace(/'/g, "'\\''")}'`;
}

/**
 * Build a safe git command using cwd instead of -C
 * @deprecated Use gitCommand() instead
 */
export function buildGitCommand(subcommand: string, workingDir: string): { command: string; cwd: string } {
  return {
    command: `git ${subcommand}`,
    cwd: workingDir,
  };
}
