#!/bin/bash
cd "$(dirname "$0")"

# Open browser after a short delay to let the server start
(sleep 2 && open http://localhost:3000) &

# Start the dev server
npm run dev
