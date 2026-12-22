
# M-Pesa Agent Portal

A responsive web application for M-Pesa deposit
requests and agent cash withdrawal requests.

## Requirements

- Node.js 18+
- PostgreSQL
- ZetuPay merchant account
- Authorized agent participation for cash withdrawals

## Installation

npm install

## Configuration

Copy .env.example to .env.

Configure:

- DATABASE_URL
- ADMIN_USER
- ADMIN_PASSWORD
- ZETUPAY_SECRET_KEY
- ZETUPAY_WEBHOOK_SECRET

## Database

Run:

psql "$DATABASE_URL" -f schema.sql

## Start

npm start

Open:

http://localhost:3000

## Deployment

Deploy on Render.

Build command:

npm install

Start command:

npm start

## Important

The current version records transaction requests.

Live ZetuPay collection requires the exact
current API request and callback specifications.

Cash withdrawal requires independently
authorized M-Pesa agent operations.
