#!/bin/bash
set -e

# Create independent databases for each microservice
psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" <<-EOSQL
    CREATE DATABASE users_db;
    CREATE DATABASE orders_db;
    CREATE DATABASE inventory_db;
    CREATE DATABASE payments_db;
    GRANT ALL PRIVILEGES ON DATABASE users_db TO "$POSTGRES_USER";
    GRANT ALL PRIVILEGES ON DATABASE orders_db TO "$POSTGRES_USER";
    GRANT ALL PRIVILEGES ON DATABASE inventory_db TO "$POSTGRES_USER";
    GRANT ALL PRIVILEGES ON DATABASE payments_db TO "$POSTGRES_USER";
EOSQL

echo "All microservice databases created successfully."
