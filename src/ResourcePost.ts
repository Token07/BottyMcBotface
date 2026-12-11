import Info from "./Info";
import { SharedSettings } from "./SharedSettings";
import joinArguments from "./JoinArguments";
import Discord = require("discord.js");
import { fileBackedObject } from "./FileBackedObject";
import * as fs from 'node:fs';

interface Resource {
    guildId: Discord.Snowflake
    channelId: Discord.Snowflake
    messageId: Discord.Snowflake
    notesUsed: string[]
    body: string
}

export default class ResourcePost {
    private adminchannel: Discord.GuildBasedChannel | undefined;
    private bot: Discord.Client;
    private info: Info;
    private resourceList: Resource[];

    constructor(bot: Discord.Client, sharedSettings: SharedSettings, info: Info, dataFile: string) {
        this.bot = bot;
        this.info = info;

        if (!fs.existsSync(dataFile)) { fs.writeFileSync(dataFile, JSON.stringify([])); }
        this.resourceList = fileBackedObject(dataFile);

        this.info.addNoteEditCallback(this.onNoteEdit.bind(this));
        this.bot.on("messageDelete", this.onMessageDelete.bind(this));
        this.bot.on("messageDeleteBulk", messages => messages.forEach(m => this.onMessageDelete(m)));
        this.fetchAdminChannel(sharedSettings);
    }
    // Deleting the post is how you get rid of a resource, so we stop tracking it
    private onMessageDelete(message: Discord.Message | Discord.PartialMessage) {
        const index = this.resourceList.findIndex(r => r.messageId === message.id);
        if (index === -1) return;

        this.resourceList.splice(index, 1);
    }
    private async fetchAdminChannel(sharedSettings: SharedSettings) {
        if (!this.bot.readyAt)
            return this.bot.once('clientReady', () => { this.fetchAdminChannel(sharedSettings) })
        this.adminchannel = await (await this.bot.guilds.fetch(sharedSettings.server.guildId)).channels?.cache.find(c => c.name === sharedSettings.server.guruChannel);
    }
    private async reportToAdmins(text: string) {
        if (!this.adminchannel?.isSendable()) {
            console.warn(`ResourcePost: Wanted to tell the admins "${text}", but there's no admin channel?`);
            return false;
        }
        await this.adminchannel.send(text);
        return true;
    }
    public async onResourceAdd(channel: Discord.Channel, body: string) {
        if (!channel.isSendable() || !channel.isTextBased() || channel.isDMBased()) {
            console.error("ResourcePost: Request to add a resource post to a channel but it's not sendable?");
            return false;
        }
        const [notesUsed, text] = this.parse(body);
        if (text.length > 2000) return false;

        const message = await channel.send(text);

        this.resourceList.push({
            guildId: message.guildId,
            channelId: message.channelId,
            messageId: message.id,
            notesUsed,
            body
        });

        return true;
    }
    public async onResourcePostEdit(newBody: string, message: Discord.Message<true>) {
        if (!message.editable) {
            throw new Error("Message is not editable");
        }
        const resourceEntry = this.resourceList.find(entry => entry.messageId === message.id);
        if (!resourceEntry) {
            throw new Error(`Message ${message.id} is not a known resource post`);
        }

        const [notesUsed, text] = this.parse(newBody);
        if (text.length > 2000) return false;

        await message.edit(text);

        resourceEntry.notesUsed = notesUsed;
        resourceEntry.body = newBody;
        return true;
    }
    public parse(resourceBody: string): [string[], string] {
        const regex = /\{\{([^}]+)\}\}/g;
        const matches = [...resourceBody.matchAll(regex)];

        if (matches.length === 0) return [[], resourceBody];

        let parsedBody = resourceBody;

        for (const match of matches) {
            const [fullMatch] = match;
            const noteName = match[1].trim();
            const infoText = this.info.fetchInfo(noteName, true);
            // Function replacer, otherwise $-patterns in a note would be eaten
            parsedBody = parsedBody.replace(fullMatch, () => (infoText && infoText.message + "\n") ?? `[Error: Couldn't fetch ${fullMatch}]\n`);
        }
        return [matches.map(match => match[1].trim()), parsedBody];
    }
    public async onNoteEdit(name: string, newName?: string) {
        const resourcesToUpdate = this.resourceList.filter(post => post.notesUsed.findIndex(k => k === name) !== -1);
        const goneResources: Discord.Snowflake[] = [];

        for (const resource of resourcesToUpdate) {
            // If the note was renamed, point the body at the new name before we re-render it
            if (newName) {
                const escapedName = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
                resource.body = resource.body.replace(new RegExp(`\\{\\{\\s*${escapedName}\\s*\\}\\}`, "g"), `{{${newName}}}`);
            }

            try {
                const guild = await this.bot.guilds.fetch(resource.guildId);
                const channel = await guild.channels.fetch(resource.channelId);
                if (!channel?.isSendable() || !channel.isTextBased()) { continue; } // Idek
                const message = await channel.messages.fetch(resource.messageId);
                await this.onResourcePostEdit(resource.body, message);
            }
            catch (e) {
                // The channel or the post itself is gone, so forget about it
                if (e instanceof Discord.DiscordAPIError && (e.code === 10003 || e.code === 10008)) {
                    goneResources.push(resource.messageId);
                    continue;
                }

                console.error(`ResourcePost: Couldn't update resource post ${resource.messageId} after '${name}' changed: ${e}`);
                this.reportToAdmins(`Couldn't update resource post ${resource.messageId} after note '${name}' changed: ${e}`);
            }
        }

        for (const messageId of goneResources) {
            const index = this.resourceList.findIndex(r => r.messageId === messageId);
            if (index !== -1) {
                this.resourceList.splice(index, 1);
            }
        }
    }

    public async onResourcePostCommand(message: Discord.Message<true>, isAdmin: boolean, command: string, args: string[], separators: string[]) {
        if (!isAdmin) return false;

        // cmd    1
        // (!resource add body...)
        if (args[0] !== "add" || args.length < 2) {
            return this.reportToAdmins(`<@${message.author.id}>, usage: \`!resource add <body>\``);
        }

        const body = joinArguments(args, separators, 1);
        if (!await this.onResourceAdd(message.channel, body)) {
            return this.reportToAdmins(`<@${message.author.id}>, could not post that resource, is it over 2000 characters?`);
        }

        this.reportToAdmins(`<@${message.author.id}>, posted new resource`);
        if (message.deletable) message.delete();

        return true;
    }
}
