const express= require('express');
const jwt = require('jsonwevtoken');
const bcrypt = require('bcryptjs');
const { Pool } = require('pg');
const redis = require('redis');
const amqp = require('amqplib');
const { v4: uuidv4 } = require('uuid');
const ConsulClient = require('../../shared/consul-client');
require('dotenv').config();

const app = express();
const PORT = process.env.SERVICE_PORT;
const SERVICE_NAME = process.env.SERVICE_NAME;
const JWT_SECRET = process.env.JWT_SECRET;
const JWT_REFRESH_SECRET = process.env.JWT_REFRESH_SECRET;

app.use(express.json());

//inititalize consul
const consul = new ConsulClient(process.env.CONSUL_URL);

//database
const pool = new Pool({
    connectionString: process.env.DATABASE_URL
});

//Redis
const redisClient = redis.createClient({
    url: process.env.REDIS_URL
});
redisClient.on('error', (err)=> console.error('Redis error',err));
redisClient.connect();

//RabbitMQ
let channel;
const connectRabbitMQ= async ()=>{
    try{
        const connection = await amqp.connect(process.env.RABBITMQ_URL);
        channel= await connection.createChannel();
        await channel.assertQueue('user_registered');
        await channel.assertQueue('user_updated');

        console.log('✅ Auth Service connected to RabbitMQ');

    }catch(error){
        console.error('RabbitMQ connection error:', error);
        setTimeout(connectRabbitMQ, 5000);
            
    }
}
connectRabbitMQ();

//Health check
app.get('/health', (req,res) => {
    res.json({
        status: 'OK',
        service: SERVICE_NAME,
        prt: PORT,
        timestamp: new Date().toISOString()
    });
});

//token generation
const generateAccessToken = (user)=> {
    return jwt.sign(
        {
            userId: user.id,
            username: user.username,
            email: user.email,
            role: user.role || 'user'
        },
        JWT_SECRET,
        {expiresIn: '1h'}
    );
};

const generateRefreshToken= (user)=> {
    return jwt.sign(
        { userId: user.id },
        JWT_REFRESH_SECRET,
        { expiresIn: '7d'}

    );
};

// Register

app.post('/api/auth/register', async(req, res) => {
    try{
        const { username, email, password, firstName, lastName, phone } = req.body;
        
        if(!username || !email || !password){
            return res.status(400).json({ error: 'Username, email, and password required'});
        }

        const existing = await pool.query('SELECT * FROM users WHERE username = $1 OR email = $2',
            [username, email]
        );

        if(existing.rows.length > 0){
            return res.status(400).json({ error: 'Username or email already exists'});
        }

        const salt = await bcrypt.genSalt(10);
        const hashedPassword= await bcrypt.hash(password, salt);

        const userId = uuidv4();

        const result = await pool.query(
            `INSERT INTO users (id, username, email, password, first_name,last_name, phone, salt) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
            RETURNING id,username,email,first_name,last_name,phone, role, created_at`,
             [userId,username,email,hashedPassword, firstName,lastName,phone,salt]
        );

        const user = result.rows[0];

        const accessToken = generateAccessToken(user);
        const refreshToken = generateRefreshToken(user);

        await redisClient.setEx(
            `user:${user.id}`,3600, JSON.stringify(user)
        );

        if(channel){
            channel.sendToQueue('user_registered', Buffer.from(JSON.stringify({
                userId: user.id,
                username: user.username,
                email: user.email,
                timestamp:new Date().toISOString()
            })));
        }

        res.status(201).json({
            user: {
                id: user.id,
                username: user.username,
                email: user.email,
                firstName: user.first_name,
                lastName: user.last_name,
                phone: user.phone,
                role:user.role
            },
            accessToken,
            refreshToken
        });

    }catch(error){
        console.error('Registration error', error);
        res.status(500).json({ error: 'Registration failed'});
    }
});

// Login
app.post('/api/auth/login', async (req,res) => {
    try{
        const { username, password } = req.body;

        if(!username || !password){
            return res.status(400).json({ error: 'Username and password required'});

        }

        const result  = await pool.query(
            'SELECT * FROM users WHERE username = $1 OR email = $1',[username]
        );

        if(result.rows.length === 0 ){
            return res.status(401).json({ error: 'Invalid credentials'});
        }

        const user = result.rows[0];

        const validPassword = await bcrypt.compare(password, user.password);
        if(!validPassword){
            return res.status(401).json({ error: 'Invalid creadentials'});

        }
        await pool.query(
            'update users SET last_login = NOW() WHERE id = $1',
            [user.id]
        );


        const accessToken = generateAccessToken(user);
        const refreshToken = generateRefresh(user);

        await redisClient.setEx(
            `refresh_token:${refreshToken}`,604800,
            JSON.stringify({ userId: user.id})
        );

        await redisClient.setEx(
            `user:${user.id}`,
            3600,
            JSON.stringify({
                id: user.id,
                username: user.name,
                email: user.email,
                firstName: user.first_name,
                lastName: user.last_name,
                phone: user.phone,
                role: user.role
            })
        );

        res.json({
            user:{
                id: user.id,
                username: user.username,
                email: user.email,
                firstName: user.first_name,
                lastName: user.last_name,
                phone: user.phone,
                role: user.role
            },
            accessToken,
            refreshToken
        });
    }catch(error){
        console.error('Login error:', error);
        res.status(500).json({error: 'Login failed' });
    }
});

// Token
app.post('/api/auth/verify', async (req, res) => {
    try{
        const { token } = req.body;
        if( !token){
            return res.status(401).json({ valid: false, error: 'No token provided'});
        }
        const blacklisted = await redisClient.get(`blacklist:${token}`);
        
        if(blacklisted) {
            return res.status(401).json({ valid: false, error: 'Token revoked'});
        }

        const decoded = jwt.verify(token, JWT_SECRET);

        let userData = await redisClient.get(`user:${decoded.userId}`);
        if(!userData) {
            const result = await pool.query(
                ' SELECT id, username, email, first_name, last_name, role FROM users WHERE id = $1',[decoded.userId]
            );

            if(result.rows.length === 0){
                return res.status(401).json({ valid: false, error: 'User not found'});
            }
            userData = JSON.stringify(result.rows[0]);
            await redisClient.setEx(`user:${decoded.userId}`, 3600, userData);
        }

        const user = JSON.parse(userData);

        res.json({
            valid: true,
            user: {
                id: user.id,
                username: user.username,
                email: useReducer.email,
                firstName: user.first_name,
                lastName: user.last_name,
                role: user.role
            }
        });
    }catch(error){
        res.status(401).json({ valid: false, error: 'Invalid token'});
    }
});

// Logout 

app.post('/api/auth/logout', async (req, res) => {
    try{
        const { refreshToken } = req.body;

        if(refreshToken){
            await redisClient.del(`refresh_token: ${refreshToken}`);
        }

        const authHeader = req.headers.authorization;

        if(authHeader){
            const accessToken = authHeader.split(' ')[1];
            if(accessToken){
                const decoded = jwt.decode(accessToken);
                if(decoded && decoded.exp) {
                    const ttl = decoded.exp - Math.floor(Date.now() /1000);
                    if(ttl>0){
                        await redisClient.setEx(`blacklist: ${accessToken}`, ttl, 'revoked');
                    }
                }
            }
        }
        res.json({ message: 'Logged out successfully' });
    } catch(error){
        console.error('Logout error: ',error);
        res.status(500).json({ error: 'Logout failed'});
    }
});

// refresh token

app.post('/api/auth/refresh', async( req,res) => {
    try{
        const { refreshToken } = req.body;

        if(!refreshToken){
            return res.status(400).json({ error: 'Refresh token required'});
        }

        const tokenData = await redisClient.get(`refresh_token: ${refreshToken}`);
        if(!tokenData) {
            returnres.status(401).json({ error: 'Invalid refresh token'});
        }

        const { userId } = JSON.parse(tokenData);
        const result = await pool.query(
            'SELECT id, username, email, first_name, last_name, role FROM users WHERE id = $1',[userId]);
        if( result.rows.length === 0){
            return res.status(401).json({ error: 'User not found'});
        }

        const user = result.rows[0];

        const newAccessToken = generateAccessToken(user);
        const newRefreshToken = generateRefreshToken(user);

        await redisClient.del(`refresh_token:${refreshToken}`);
        await redisClient.setEx(
            `refresh_token:${newRefreshToken}`,
            604800,
            JSON.stringify({ userId: user.id })
        );

        res.json({
            accessToken: newAccessToken,
            refreshToken: newRefreshToken
        });
    }catch(error){
        console.error('Refresh error: ', error);
        res.status(500).json({ error: 'Rfresh failed' });
    }

    

});

// get profile
app.get('/api/auth/profile/:userId', async (req,res) => {
    try{
        const { userId } = req.params;

        const cached = await redisClient.get(`user:${userId}`);
        if(cached) {
            return res.json(JSON.parse(cached));
        }

        const result = await pool.query(
             'SELECT id, username,email, first_name, last_name, phone, role, created_at, last_login FROM users WHERE id = $1',[userId]
        );

        if(result.rows.length === 0){
            return res.status(404).json({ error: 'User not found'});
        }

        const  user = result.rows[0];
        await redisClient.setEx(`user:${userId}`, 3600, JSON.stringify(user));

        res.json(user);


    }catch(error){
        console.error('Profile error:', error);
        res.status(500).json({error: 'Failed to get  profile'});
            
    }
});


// Init database
const initDB = async () => {
    try{
        await pool.query(`
            CREATE TABLE IF NOT EXISTS users (
            id UUID PRIMARY KEY,
            username VARCHAR(50) UNIQUE NOT NULL,
            email VARCHAR(100) UNIQUE NOT NULL,
            password VARCHAR(255) NOT NULL,
            salt VARCHAR(255),
            first_name VARCHAR(255),
            last_name VARCHAR(255),
            phone VARCHAR(20),
            role VARCHAR(20) DEFAULT 'user',
            created_at TIMESTAMP DEFAULT NOW(),
            updated_at TIMESTAMP DEFAULT NOW(),
            last_login TIMESTAMP
            );
            CREATE INDEX IF NOT EXISTS idx_users_username ON users(username);
            CREATE INDEX IF NOT EXISTS idx_users_email ON users(email);
            `);
            console.log('✅ Auth Service: Users table ready');
            
    }catch(error){
        console.error('Database init error', error.message);
        
    }
}

initDB();

// Register with Consul
const registerWithConsul = async () => {
    const serviceId = `${SERVICE_NAME}-${PORT}-${Date.now()}`;
    await consul.registeredService(SERVICE_NAME, serviceId, PORT, '/health',['auth','v1']);
};

// shutdown handler
process.on('SIGTERM', async () => {
    console.log(`Shutting down ${SERVICE_NAME}...`);
    process.exit(0);
    
});

// start server

app.listen(PORT, async () => {
    console.log(`🔐 ${SERVICE_NAME} running on port ${PORT}`);
    await registerWithConsul();
    
})