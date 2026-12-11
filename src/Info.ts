import { fileBackedObject } from "./FileBackedObject";
import { SharedSettings } from "./SharedSettings";

import url = require("url");
import { randomUUID } from 'crypto';

import Botty from "./Botty";
import CategorisedMessage from "./CategorisedMessage";
import Discord = require("discord.js");
import { levenshteinDistance } from "./LevenshteinDistance";
import VersionChecker from "./VersionChecker";
import joinArguments from "./JoinArguments";
import InteractionManager from "./InteractionManager";

interface InfoFile {
    messages: InfoData[];
    categories: Category[];
    recents: string[];
}

interface Category {
    icon: string;
    explanation: string;
}

export interface InfoData {
    command: string;
    message: string;
    counter: number;
    categoryId: string;
}

class ReactionListener {
    public user: Discord.User;
    public message: Discord.Message;
    public callback: (emoji: Discord.ReactionEmoji | Discord.Emoji, listener: ReactionListener) => void;
}

class InfoError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "InfoError";
        Object.setPrototypeOf(this, InfoError.prototype);
    }
}

export default class Info {
    private botty: Botty;
    private userId: string;
    private infos: InfoData[];
    private categories: Category[] = [];
    private recents: string[];
    private sharedSettings: SharedSettings;
    private command: string;
    private versionChecker: VersionChecker;

    private adminCommands = ["add", "remove", "replace", "rename"];
    private badNoteNames = ["list"];

    private reactionListeners: ReactionListener[] = [];
    private categorisedMessages: { [msgId: string]: CategorisedMessage } = {};
    private noteEditCallbacks: ((name: string, newName?: string) => void)[] = [];

    constructor(botty: Botty, interactionManager: InteractionManager, sharedSettings: SharedSettings, userFile: string, versionChecker: VersionChecker) {
        console.log("Requested Info extension..");
        this.botty = botty;
        this.command = sharedSettings.info.command;
        this.versionChecker = versionChecker;
        this.sharedSettings = sharedSettings;

        const file = fileBackedObject<InfoFile>(userFile, "www/" + userFile);
        this.infos = file.messages;
        this.recents = file.recents;

        console.log("Successfully loaded info file.");

        botty.client.on("messageReactionAdd", this.onReaction.bind(this));
        botty.client.on("messageCreate", this.onMessage.bind(this));
        botty.client.on("clientReady", () => {

            this.userId = botty.client.user!.id;
            if (this.userId == null)
                throw new Error("Unexpected error on bot.ready => User is null?");

            for (const category of file.categories) {

                if (category.icon.indexOf("%") >= 0) {
                    // TODO: Better identifier for Unicode emojis
                    this.categories.push(category);
                    continue;
                }

                const emoji = botty.client.emojis.cache.get(category.icon);
                if (!emoji) {
                    console.warn(`Cannot find emoji ${category.icon} for the info categories!`);
                    continue;
                }

                this.categories.push({
                    icon: emoji.identifier,
                    explanation: category.explanation,
                });
            }
        });
        botty.client.on("interactionCreate", this.adminModalSubmit.bind(this));
        const command = new Discord.SlashCommandBuilder()
        .setName("note")
        .setDescription("Infos")
        .addStringOption(opt => opt
            .setName("name")
            .setDescription("Name of the note")
            .setAutocomplete(true)
            .setRequired(true)
        ).addBooleanOption(opt => opt
            .setName("ephemeral")
            .setDescription("Make the response only visible to you")
        );
        interactionManager.addSlashCommand(command.toJSON(), true, false, this.onInteraction.bind(this));
    }

    // Lets other extensions (ResourcePost) know that a note changed, so they can update their own copies of it
    public addNoteEditCallback(callback: (name: string, newName?: string) => void) {
        this.noteEditCallbacks.push(callback);
    }

    private onNoteEdited(name: string, newName?: string) {
        for (const callback of this.noteEditCallbacks) {
            try {
                callback(name, newName);
            }
            catch (e) {
                console.error(`Received an error while telling someone that note '${name}' changed: ${e}`);
            }
        }
    }

    public onReaction(messageReaction: Discord.MessageReaction, user: Discord.User) {

        if (user.id === this.userId) return;

        const listener = this.reactionListeners.find(l => l.message.id === messageReaction.message.id && messageReaction.users.cache.has(user.id));
        if (!listener) return;

        if (listener.user.id === user.id) {
            listener.callback(messageReaction.emoji, listener);
        }

        // Remove reaction if we're on our server.
        if (messageReaction.message.guild && messageReaction.message.guild.id === this.sharedSettings.server.guildId) {
            messageReaction.remove();
        }
    }

    private async onMessage(message: Discord.Message) {
        if (message.author.bot) return;

        const messageContent = message.content.toLowerCase();
        if (!/\bhow long\b/.test(messageContent) ||
            !/\bapps?\b|\bapplications?\b|\bapproved?\b|\bapprovals?\b|\bpending\b/.test(messageContent)) return;

        const infoData = this.fetchInfo("how-long", true);
        if (!infoData) return;

        try {
            const response = this.prepareNote(infoData);
            await message.reply(response);
        }
        catch (e) {
            if (e instanceof Discord.DiscordAPIError) {
                console.error(`Received DiscordAPIError while outputting an info ticket: ${e.code} "${e.message}"`);
            }
            else {
                console.error(`Received unknown error while outputting an info ticket: ${e}"`);
            }
        }
    }

    private validateNoteName(name: string) {
        return /^[a-z0-9-]+$/i.test(name);
    }

    private prepareNote(infoData: InfoData) {
        let response = infoData.message;
        response = response.replace(/{ddragonVersion}/g, this.versionChecker.ddragonVersion);
        response = response.replace(/{gameVersion}/g, this.versionChecker.gameVersion);
        response = response.replace(/{counter}/g, (infoData.counter || 0).toString());

        this.addRecent(infoData);
        return response;
    }

    public async onAll(message: Discord.Message, isAdmin: boolean, command: string, args: string[]) {
        let response: string | undefined;
        if (args.length === 0) return;
        const name = args[0].toLowerCase();

        if (!this.validateNoteName(name)) return;

        const infoData = this.fetchInfo(name);

        // if we got a valid note, replace variables
        if (infoData) {
            response = this.prepareNote(infoData);
        }

        // if we didnt get a valid note from fetchInfo, we return;
        if (!response) return;

        try {
            //this.recents.push(infoData?.command!);
            if (this.recents.length > 24) { this.recents.splice(0, this.recents.length-24); }
            if (!message.channel.isSendable()) return;
            await message.channel.send(response + "\n\n-# (using the chat command for notes is deprecated, please use the slash command)");
        }
        catch (e) {
            if (e instanceof Discord.DiscordAPIError) {
                console.error(`Received DiscordAPIError while outputting an info ticket: ${e.code} "${e.message}"`);
            }
            else {
                console.error(`Received unknown error while outputting an info ticket: ${e}"`);
            }
        }
    }

    public async onNote(message: Discord.Message, isAdmin: boolean, command: string, args: string[], separators: string[]) {
        if (!message.channel.isSendable()) return;
        // the note we are trying to fetch (or the sub-command)
        const action = args[0];

        // if no params, we print the list
        if (args.length === 0) {
            this.handleNoteList(message, false);
            return;
        }

        // a non-admin account tried to use one of the sub-commands, so we stop
        if (!isAdmin && this.adminCommands.some(x => x === action)) {
            return;
        }

        if (action === "list") {
            //this.handleNoteList(message, args[1] === "here");
            this.handleNoteList(message, false);
            return;
        }

        if (action === "add") {
            this.handleNoteAdd(message, isAdmin, command, args, separators);
            return;
        }

        if (action === "remove") {
            this.handleNoteRemove(message, isAdmin, command, args);
            return;
        }

        if (action === "rename") {
            this.handleNoteRename(message, isAdmin, command, args);
            return;
        }

        if (action === "replace") {
            this.handleNoteReplace(message, isAdmin, command, args, separators);
            return;
        }

        return this.onAll(message, isAdmin, command, args);
    }

    private handleNoteReplace(message: Discord.Message, isAdmin: boolean, command: string, args: string[], separators: string[]) {
        if (!message.channel.isSendable()) return;
        // we need more than 2 arguments to replace a note.
        //   cmd    1     2     3++
        // (!note replace name data...)
        if (args.length <= 2) {
            return;
        }

        const noteName = args[1].toLowerCase();

        const info = this.infos.find(inf => {
            return inf.command === noteName;
        });

        if (info) {
            const body = joinArguments(args, separators, 2);
            info.message = body;

            this.onNoteEdited(noteName);
            message.channel.send(`Note '${noteName}' has been changed to:\n${body}`);
            return;
        }

        message.channel.send("Unable to find note with that name!");
    }
    // This one is intended for interactions
    // TODO: Combine handleNoteReplace functions
    private handleNoteReplace2(noteName: string, body: string, category: string) {
        noteName = noteName.toLowerCase();

        if (!this.validateNoteName(noteName)) { throw new Error("This note name is not valid"); }

        const info = this.infos.find(inf => {
            return inf.command === noteName;
        });

        if (info) {
            info.message = body
            info.categoryId = category

            this.onNoteEdited(noteName);
            return true;
        }
        throw new InfoError("Could not find a note with the name " + noteName);
    }
    private handleNoteRename(message: Discord.Message, isAdmin: boolean, command: string, args: string[]) {
        if (!message.channel.isSendable()) return;
        // we need 3 arguments to rename a note.
        //   cmd    1     2      3
        // (!note rename name newname)
        if (args.length !== 3) {
            return;
        }

        const noteName = args[1].toLowerCase();
        const newNoteName = args[2].toLowerCase();

        if (this.adminCommands.indexOf(newNoteName) >= 0 || this.badNoteNames.indexOf(newNoteName) >= 0) {
            message.channel.send("This note is a note command or a disallowed note name, and cannot be used.");
            return;
        }

        const info = this.infos.find(inf => {
            return inf.command === noteName;
        });

        if (info) {

            const other = this.infos.find(inf => {
                return inf.command === newNoteName;
            });

            if (!other) {
                info.command = newNoteName;

                this.onNoteEdited(noteName, newNoteName);
                message.channel.send(`Note '${noteName}' has been renamed to '${newNoteName}'`);
                return;
            }

            message.channel.send(`Note '${newNoteName}' already exists`);
            return;
        }

        message.channel.send("Unable to find note with that name!");
    }

    private handleNoteRemove(message: Discord.Message, isAdmin: boolean, command: string, args: string[]) {
        if (!message.channel.isSendable()) return;
        // we need 2 arguments to remove a note.
        //   cmd    1     2
        // (!note remove name)
        if (args.length !== 2) {
            return;
        }

        const noteName = args[1].toLowerCase();

        const index = this.infos.findIndex(info => {
            return info.command === noteName;
        });

        if (index === -1) return;

        this.infos.splice(index, 1);

        this.onNoteEdited(noteName);
        message.channel.send(`Successfully removed ${noteName}`);
    }

    private async handleNoteAdd(message: Discord.Message, isAdmin: boolean, command: string, args: string[], separators: string[]) {
        if (!message.channel.isSendable()) return;
        // we need atleast 3 arguments to add a note.
        //  cmd   1   2    3
        // (!note add name message)
        if (args.length < 3) {
            return;
        }

        const name = args[1].toLowerCase();
        const text = joinArguments(args, separators, 2);

        if (this.adminCommands.indexOf(name) >= 0 || this.badNoteNames.indexOf(name) >= 0) {
            message.channel.send("This note is a note command or a disallowed note name, and cannot be used.");
            return;
        }

        let reply = await message.channel.send("What category would you like to put it in?");
        if (Array.isArray(reply)) reply = reply[0];

        this.addReactionListener({
            user: message.author,
            message: reply,
            callback: async (emoji: Discord.Emoji, listener: ReactionListener) => {

                if (!this.categories.find(c => emoji.identifier === c.icon))
                    return; // Not a valid category.

                try {
                    if (!message.channel.isSendable()) return;
                    await message.channel.send(this.addInfo(name, text, emoji));
                }
                catch (e) {
                    if (e instanceof Discord.DiscordAPIError) {
                        console.error(`Received DiscordAPIError while outputting an add info message: ${e.code} "${e.message}"`);
                    }
                    else {
                        console.error(`Received unknown error while outputting an add info message: ${e}"`);
                    }
                }
            },
        });

        for (const category of this.categories)
            await reply.react(category.icon).catch((reason) => console.log(`Cannot react with category '${category}', reason being: ${reason}`));
        return;
    }

    private handleNoteAdd2(name: string, text: string, category: string) {
        name = name.toLowerCase();
        let emoji;
        if (this.adminCommands.indexOf(name) >= 0 || this.badNoteNames.indexOf(name) >= 0) {
            throw new InfoError("This note is a note command or a disallowed note name, and cannot be used.");
        }
        if (!category) {
            throw new InfoError("The requested category could not be found");
        }
        if (!this.categories.find(c => c.icon == category)) {
            throw new InfoError("The requested category could not be parsed");
        }
        // addInfo only checks for the 'identifier' property
        if (category.indexOf("%") >= 0) {
            emoji = category
        }
        else if (category.indexOf(":") >= 0){
            emoji = this.botty.client.emojis.cache.get(category.split(":")[1]);
        }
        if (!emoji) {
            throw new InfoError("The requested category could not be parsed");
        }
        return this.addInfo(name, text, emoji as any );
    }

    private addInfo(command: string, message: string, category: Discord.Emoji) {
        const alreadyExists = this.infos.some(info => info.command === command);
        if (alreadyExists) {
            return "A note with that name already exists";
        }

        if (this.adminCommands.indexOf(command) >= 0 || this.badNoteNames.indexOf(command) >= 0) {
            return "This note is a note command or a disallowed note name, and cannot be used.";
        }

        const newInfo: InfoData = {
            command,
            counter: 0,
            message,
            categoryId: category.identifier,
        };

        this.infos.push(newInfo);
        this.infos.sort((a, b) => a.command.localeCompare(b.command));

        // A resource post could be waiting on this note
        this.onNoteEdited(command);
        return `Successfully added ${command} with category ${category}`;
    }

    private async handleNoteList(message: Discord.Message, isLocal: boolean) {
        if (!message.channel.isSendable()) return;
        const maxLength = 80;

        if (!isLocal) {
            message.channel.send(url.resolve(this.sharedSettings.botty.webServer.relativeLiveLocation, "notes"));
            return;
        }

        let firstPage: Discord.EmbedBuilder | null = null;
        const pages: { [emoji: string]: Discord.EmbedBuilder } = {};
        for (const category of this.categories) {
            const categoryItems = this.infos.filter(i => i.categoryId === category.icon);

            const page = new Discord.EmbedBuilder();
            page.setTitle(category.explanation);

            for (const item of categoryItems) {
                const content = item.message.length > maxLength ? item.message.substr(0, maxLength - 3) + "..." : item.message;
                page.addFields({name: "!note " + item.command, value: content});
            }

            if (!firstPage) firstPage = page;
            pages[category.icon] = page;
        }

        if (!firstPage)
            return;

        let replies = await message.channel.send({ embeds: [firstPage] });
        let reply: Discord.Message = Array.isArray(replies) ? replies[0] : replies;

        this.categorisedMessages[reply.id] = new CategorisedMessage(pages);

        this.addReactionListener({
            user: message.author,
            message: reply,
            callback: (emoji: Discord.Emoji, listener: ReactionListener) => {

                const cat = this.categories.find(c => emoji.identifier === c.icon);
                if (!cat) return; // Not a valid category.

                const page = this.categorisedMessages[listener.message.id].setPage(emoji);

                listener.message.edit({ embeds: [page] });
            },
        });

        for (const category of this.categories)
            await reply.react(category.icon).catch((reason) => console.log(`Cannot react with category '${category}', reason being: ${reason}`));
    }

    public fetchInfo(command: string, trueMatch: boolean = false): InfoData | null {

        if (command.length === 0) return null;
        if (command.length > 300) return { message: `Stop it. Get some help.`, counter: 0, command, categoryId: "" };

        let info = this.infos.find(inf => {
            return inf.command === command;
        });

        if (!info) {
            const data = this.infos.slice()
                .map(i => {
                    return {
                        command: i.command,
                        score: levenshteinDistance(command, i.command),
                    };
                })
                .filter(s => s.score <= this.sharedSettings.info.maxScore)
                .sort((a, b) => a.score - b.score);

            // if there is more than one note, print the list
            if (data.length > 1) {
                if (trueMatch) { return null; }
                let message = "Did you mean: ";
                message += data.map(s => "`" + s.command + "`").join(", ") + "?";
                return { message, counter: 0, command, categoryId: "" };
            }

            if (data.length === 1) {
                // if theres only one note, use it..
                const orig = this.infos.find(x => x.command === data[0].command)!;

                // Return a copy
                info = Object.assign({}, orig);
                if (!trueMatch) {
                    info.message = `Assuming you meant \`${info.command}\`: ${info.message}`;
                }

                orig.counter = orig.counter != null ? orig.counter + 1 : 0;
            }

            if (!info) {
                if (trueMatch) { return null; }
                return { message: `No note with the name ${command} was found.`, counter: 0, command, categoryId: "" };
            }
        }

        // Backwards compatibility
        if (info.counter === undefined || info.counter === null) {
            info.counter = 0;
        }

        info.counter++;
        return info;
    }

    private addReactionListener(listener: ReactionListener) {
        this.reactionListeners.push(listener);

        // Remove old listeners.
        if (this.reactionListeners.length > this.sharedSettings.info.maxListeners) {
            const oldListener = this.reactionListeners.splice(0, 1)[0];
            oldListener.message.delete();
        }
    }

    public onInteraction(interaction: Discord.ChatInputCommandInteraction | Discord.AutocompleteInteraction, isAdmin: boolean) {
        if (interaction.channel && !interaction.channel.isSendable()) return;
        if (interaction.commandName !== "note") throw new Error("Unknown command");

        const noteName = interaction.options.get("name")?.value?.toString().toLocaleLowerCase() || "";
        const ephemeral = interaction.options.get("ephemeral")?.value as boolean ?? false;
        if (interaction.isAutocomplete()) {
            const autocompleteText = interaction.options.getFocused(true).value;
            const responses = this.fetchAutoComplete(autocompleteText);
            return interaction.respond(responses.slice(0, 24)).catch((e) => console.error("Autocomplete interaction response failed", e.stack));
        }
        if (this.adminCommands.includes(noteName.split(" ")[0])) return this.adminInteraction(interaction, noteName.split(" ")[0]);
        if (!this.validateNoteName(noteName)) return interaction.reply({content: "This note name is not valid", flags: Discord.MessageFlags.Ephemeral});

        const infoData = this.fetchInfo(noteName)
        if (infoData) return interaction.reply({content: this.prepareNote(infoData), flags: ephemeral ? Discord.MessageFlags.Ephemeral : []})
        interaction.reply({content: "Something went wrong", flags: Discord.MessageFlags.Ephemeral});
    }
    public fetchAutoComplete(autocompleteText: string): Array<{ name: string; value: string }>  {
            if (autocompleteText == "") return [...new Set<string>(this.recents)].filter(r => r.length <= 100).slice(0, 24).map((r => { return {name: r, value: r} }));
            if (
                autocompleteText.startsWith("add ") ||
                autocompleteText.startsWith("remove ") || 
                autocompleteText.startsWith("replace ")
            ) {
                return this.fetchAutoComplete(autocompleteText.substring(autocompleteText.indexOf(" ")+1))
                .map(entry => {
                    const startWord = autocompleteText.substring(0, autocompleteText.indexOf(" "))
                    entry.name = startWord + " " + entry.name
                    entry.value = startWord + " " + entry.value
                    return entry;
                })
            }
            const startsWithNotes = this.infos.filter(info => info.command.startsWith(autocompleteText));
            const matchingNotes = this.infos.filter(info => !info.command.startsWith(autocompleteText) && info.command.indexOf(autocompleteText) !== -1);
            const responses = [...startsWithNotes, ...matchingNotes].map(info => { return {name: info.command, value: info.command} });

            return responses;
    }
    public async adminInteraction(interaction: Discord.ChatInputCommandInteraction, command: string) {
        //const command = interaction.options.get("name")?.value?.toString().toLocaleLowerCase() || "";

        if (command.startsWith("replace") || command.startsWith("add")) {
            const customId = (command == "replace") ? "noteAdminReplace" : "noteAdminAdd";
            const title = (command == "replace") ? "Replace Note" : "Add Note";
            const modal = new Discord.ModalBuilder()
                .setCustomId(customId + ":" + randomUUID())
                .setTitle(title);
            const nameInput = new Discord.TextInputBuilder()
                .setCustomId('nameTextInput')
                .setStyle(Discord.TextInputStyle.Short)
                .setRequired(true)
                .setPlaceholder("Name of the note");
            const nameLabel = new Discord.LabelBuilder()
                .setLabel("What note would you like to " + ((command == "replace") ? "replace" : "add") + "?")
                .setTextInputComponent(nameInput);
            const contentInput = new Discord.TextInputBuilder()
                .setCustomId("contentInput")
                .setStyle(Discord.TextInputStyle.Paragraph)
                .setRequired(true);
            const contentLabel = new Discord.LabelBuilder()
                .setLabel("Text")
                .setTextInputComponent(contentInput);
            const categoryMenu = new Discord.StringSelectMenuBuilder()
                .setCustomId("category")
                .setPlaceholder("Choose a category")
                .addOptions(this.categories.map(category => {
                    return {
                        label: category.explanation,
                        value: category.icon,
                        emoji: category.icon
                    }
                }));
            const categoryLabel = new Discord.LabelBuilder()
                .setLabel("Category")
                .setStringSelectMenuComponent(categoryMenu);

            // See if a "note name" starts with an admin command
            let noteName = interaction.options.get("name")?.value?.toString().toLocaleLowerCase().split(" ") || [];
            if (noteName.length == 2) {
                nameInput.setValue(noteName[1]);
                const infoData = this.fetchInfo(noteName[1], true);
                if (infoData) {
                    contentInput.setValue(infoData?.message);
                    categoryMenu.setOptions(this.categories.map(category => {
                    return {
                        label: category.explanation,
                        value: category.icon,
                        emoji: category.icon,
                        default: (infoData.categoryId == category.icon) ? true : undefined
                    }
                }));
                }
            }

            modal.addLabelComponents(nameLabel, contentLabel, categoryLabel);

            await interaction.showModal(modal).catch((e) => console.error(e, e.stack));
        }
        else if (command == "remove") {
            const modal = new Discord.ModalBuilder().setCustomId('noteAdminRemove').setTitle('Remove Note');
            const nameInput = new Discord.TextInputBuilder().setCustomId('nameTextInput').setPlaceholder("Note name");
            const nameLabel = new Discord.LabelBuilder().setLabel("What note would you like to remove?").setTextInputComponent(nameInput);

            modal.addLabelComponents(nameLabel);

            await interaction.showModal(modal);
        }
    }
    public async adminModalSubmit(modal: Discord.Interaction) {
        if (!modal.isModalSubmit()) return;
        if (!modal.customId.startsWith("noteAdminReplace") && !modal.customId.startsWith("noteAdminAdd")) return;
        if (!modal.guild) {
            await modal.reply("This command only works in a guild context.");
            return;
        }

        const guildMember = modal.guild.members.cache.find(u => u.id === modal.user.id);
        if (!guildMember) {
            await modal.reply({content: "I was unable to verify your roles, try again.", flags: Discord.MessageFlags.Ephemeral});
            return;
        }

        if (!this.sharedSettings.commands.adminRoles.some(x => guildMember.roles.cache.has(x)))  {
            await modal.reply({content: "You don't have access to perform this action.", flags: Discord.MessageFlags.Ephemeral});
            return;
        }

        const noteName = modal.fields.getTextInputValue("nameTextInput");
        const noteDesc = modal.fields.getTextInputValue("contentInput");
        const noteCategory = modal.fields.getStringSelectValues("category");

        if (modal.customId.startsWith("noteAdminReplace")) {
            try {
                this.handleNoteReplace2(noteName, noteDesc, noteCategory[0]);
                await modal.reply(`Note '${noteName}' has been changed to:\n${noteDesc}`);
            }
            catch (e) {
                if (e instanceof InfoError) {
                    await modal.reply({content: e.message}).catch(e => console.error(e));
                    return;
                }
                console.error(e, e.stack);
                await modal.reply({content: "An error occurred", flags: Discord.MessageFlags.Ephemeral}).catch(e => console.error(e));
            }
        }
        else if (modal.customId.startsWith("noteAdminAdd")) {
            await modal.reply({content: this.handleNoteAdd2(noteName, noteDesc, noteCategory[0]) }).catch(e => console.error(e, e.stack));
        }
    }
    private addRecent(infoData: InfoData) {
        if (!this.recents) {
            this.recents = [];
        }
        this.recents.push(infoData.command);
    }
}
