// Desktop entry point.
import type * as vscode from 'vscode';
import { activateWith, type Api } from './activate';
import { nativePlatform } from './nativePlatform';

export function activate(context: vscode.ExtensionContext): Api {
  return activateWith(context, nativePlatform(context));
}

export function deactivate() {}
