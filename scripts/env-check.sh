#!/bin/bash
# SPDX-License-Identifier: AGPL-3.0-or-later

# Environment check script for Harbour
# Verifies all dependencies, environment variables, and tools are properly configured
# Output is structured for AI agents: blocking issues first, then passing checks

# Colors and symbols
check="✓"
warn="⚠️"

# Arrays to collect results
blockers=()
blocker_commands=()
optional=()
optional_commands=()
ready=()

# --- Collect check results ---

# Check Node.js. The floor is the .nvmrc major, which CI tests and devEngines.runtime pins for
# production; engines.node accepts it and newer (LIN-3788, LIN-4419; tied by node-version-pin.test.js).
repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
required_major=$(tr -d '[:space:]v' < "$repo_root/.nvmrc" 2>/dev/null | cut -d. -f1)
if command -v node &> /dev/null; then
  node_version=$(node --version | sed 's/v//')
  node_major=$(echo "$node_version" | cut -d. -f1)
  if ! [[ "$required_major" =~ ^[0-9]+$ ]]; then
    ready+=("Node.js $node_version (no .nvmrc pin found; floor not checked)")
  elif [ "$node_major" -ge "$required_major" ]; then
    ready+=("Node.js $node_version (≥$required_major required; CI tests $required_major — .nvmrc)")
  else
    blockers+=("Upgrade Node.js (current: $node_version, need ≥$required_major)")
    blocker_commands+=("Install Node.js $required_major+ (nvm install; see .nvmrc) or from https://nodejs.org")
  fi
else
  blockers+=("Install Node.js")
  if [[ "$required_major" =~ ^[0-9]+$ ]]; then
    blocker_commands+=("Install Node.js $required_major+ (nvm install; see .nvmrc) or from https://nodejs.org")
  else
    blocker_commands+=("Install Node.js (see .nvmrc) or from https://nodejs.org")
  fi
fi

# Check npm
if command -v npm &> /dev/null; then
  npm_version=$(npm --version)
  ready+=("npm $npm_version")
else
  blockers+=("Install npm")
  blocker_commands+=("Comes with Node.js installation")
fi

# Check node_modules
deps_installed=0
if [ -d "node_modules" ]; then
  ready+=("Dependencies installed")
  deps_installed=1
else
  blockers+=("Install dependencies (required for Linear CLI and web app)")
  blocker_commands+=("npm install")
fi

# Check .env file (optional - only needed for web app OAuth)
env_exists=0
if [ -f ".env" ]; then
  ready+=(".env file exists")
  env_exists=1
else
  if [ -f ".env.example" ]; then
    optional+=("Create .env file")
    optional_commands+=("cp .env.example .env")
  fi
fi

# NODE_ENV (LIN-4679): the server refuses to boot unless it is exactly
# production, development or test (lib/deployment-mode.js).
if [ -n "$NODE_ENV" ] || { [ -f ".env" ] && grep -qE '^NODE_ENV=(production|development|test)$' .env; }; then
  ready+=("NODE_ENV")
else
  optional+=("Set NODE_ENV (the server will not start without it)")
  optional_commands+=("Add to .env: NODE_ENV=development (or use npm run dev)")
fi

# Check environment variables for OAuth (optional - only needed for web app)
if [ -n "$SESSION_SECRET" ]; then
  ready+=("SESSION_SECRET")
else
  optional+=("Set SESSION_SECRET")
  optional_commands+=("Add to .env: SESSION_SECRET=\"your-secret-here\"")
fi

if [ -n "$LINEAR_CLIENT_ID" ]; then
  ready+=("LINEAR_CLIENT_ID")
else
  optional+=("Set LINEAR_CLIENT_ID")
  optional_commands+=("Get from https://linear.app/settings/api/applications")
fi

if [ -n "$LINEAR_CLIENT_SECRET" ]; then
  ready+=("LINEAR_CLIENT_SECRET")
else
  optional+=("Set LINEAR_CLIENT_SECRET")
  optional_commands+=("Get from https://linear.app/settings/api/applications")
fi

# Check optional environment variables
if [ -n "$LINEAR_API_KEY" ]; then
  ready+=("LINEAR_API_KEY")
fi

# Check Playwright browsers. Every candidate cache follows one standard (LIN-2386):
# it counts only when it holds a chromium* entry (chromium_headless_shell-* too),
# so an empty or firefox-only directory is still a blocker. Hand-kept list: keep it
# in step with where Playwright installs on each OS (Linux honours $XDG_CACHE_HOME).
playwright_caches=(
  "node_modules/playwright-core/.local-browsers"
  "${XDG_CACHE_HOME:-$HOME/.cache}/ms-playwright"
  "$HOME/Library/Caches/ms-playwright"
  "/ms-playwright"
)
if [ -n "$PLAYWRIGHT_BROWSERS_PATH" ]; then
  playwright_caches+=("$PLAYWRIGHT_BROWSERS_PATH")
fi
playwright_ok=0
for d in "${playwright_caches[@]}"; do
  if compgen -G "$d/chromium*" > /dev/null; then
    playwright_ok=1
    break
  fi
done

if [ "$playwright_ok" -eq 1 ]; then
  ready+=("Playwright browsers installed")
else
  blockers+=("Install Playwright browsers")
  blocker_commands+=("npx playwright install chromium --with-deps")
fi

# --- Output results ---

echo "Environment Check"
echo "─────────────────"

# Print blockers first (if any)
if [ ${#blockers[@]} -gt 0 ]; then
  echo ""
  echo "$warn ACTION REQUIRED (complete these first):"
  echo ""
  for i in "${!blockers[@]}"; do
    num=$((i + 1))
    echo "$num. ${blockers[$i]}"
    echo "   → ${blocker_commands[$i]}"
  done
fi

# Print optional items (for web app only)
if [ ${#optional[@]} -gt 0 ]; then
  echo ""
  echo "Optional (only needed for web app OAuth):"
  for i in "${!optional[@]}"; do
    echo "- ${optional[$i]}"
    echo "  → ${optional_commands[$i]}"
  done
fi

# Print ready items
if [ ${#ready[@]} -gt 0 ]; then
  echo ""
  echo "Ready:"
  for item in "${ready[@]}"; do
    echo "$check $item"
  done
fi

# Final summary for AI agents
echo ""
if [ ${#blockers[@]} -gt 0 ]; then
  echo "Status: ${#blockers[@]} issue(s) to fix before proceeding"
else
  echo "Status: All checks passed"
fi
