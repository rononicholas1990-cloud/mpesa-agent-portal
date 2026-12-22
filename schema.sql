
CREATE TABLE IF NOT EXISTS transactions (
    id BIGSERIAL PRIMARY KEY,
    reference VARCHAR(40) UNIQUE NOT NULL,
    type VARCHAR(30) NOT NULL,
    customer_phone VARCHAR(20) NOT NULL,
    agent_number VARCHAR(30) NOT NULL,
    store_number VARCHAR(30) NOT NULL,
    amount NUMERIC(12,2) NOT NULL,
    status VARCHAR(30) NOT NULL DEFAULT 'pending',
    zetupay_reference VARCHAR(100),
    agent_confirmation VARCHAR(100),
    created_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS transaction_phone_idx
ON transactions(customer_phone);

CREATE INDEX IF NOT EXISTS transaction_agent_idx
ON transactions(agent_number);

CREATE TABLE IF NOT EXISTS webhook_events (
    id BIGSERIAL PRIMARY KEY,
    event_key VARCHAR(150) UNIQUE NOT NULL,
    payload JSONB NOT NULL,
    received_at TIMESTAMPTZ DEFAULT NOW()
);
